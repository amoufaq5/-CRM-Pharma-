-- 0120_the_crm_bills_its_own_module.sql
--
-- The CRM bills its own module of CrossEngin's subscription model (docs/ADR-0010).
--
-- WHAT THE MODEL IS. A company holds ONE Stripe customer and ONE Stripe subscription, with one
-- subscription item per module it buys: `erp_core`, `erp_industry_pack`, `crm_pharma`. Each item's
-- price names its module, its user band (u10, u25, u50, u100, u200, or a per-company `quoted`
-- price) and its interval, by the lookup key `crossengin_<module>_<band>_<month|year>` or by the
-- price metadata `crossengin_module` / `crossengin_band` / `crossengin_max_users`. The ERP reads its
-- own lines from that subscription (CrossEngin ADR-0530); the CRM reads exactly one, `crm_pharma`,
-- and counts its own users against it.
--
-- WHERE THE CRM LEARNS IT. From Stripe, through its own webhook endpoint — not from the ERP. The
-- ERP's `GET /v1/meta/billing` is a person-only route (an ERP agent, which is all the CRM is to the
-- ERP, is answered `403 agent_person_only`), the CRM's API holds no ERP client by rule (ADR-0002,
-- fenced by `erp-isolation.contract.test.ts`), and a CRM whose entitlement came through the ERP
-- would go read-only for every customer the moment the ERP was down. Stripe is the one record of
-- what was sold; both products read it.
--
-- Three things, all tenant-scoped and under RLS:
--
--   crm.billing_account       the company's subscription as the CRM last saw it: its status, the
--                             `crm_pharma` line (if any), and when access stopped being full
--   crm.billing_trial_start   the step that gives a company its CRM line: a 30-day trial on a new
--                             customer, or the item added to the subscription it already has
--   crm.billable_user_count() who the CRM counts against the band
--
-- And two names on the shared lists (0104): the `billing_band_changed` notification and the
-- `billing_trial` / `billing_reconcile` jobs, composed rather than restated.

-- ---------------------------------------------------------------------------------------------
-- 1. The subscription, as the CRM last saw it
-- ---------------------------------------------------------------------------------------------

CREATE TABLE crm.billing_account (
  tenant_id               uuid PRIMARY KEY REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,

  -- Stripe's own ids. The customer is the company; the subscription is its one subscription.
  stripe_customer_id      text CHECK (stripe_customer_id IS NULL OR stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  stripe_subscription_id  text NOT NULL CHECK (stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),
  subscription_status     text NOT NULL CHECK (subscription_status IN (
                            'incomplete', 'incomplete_expired', 'trialing', 'active',
                            'past_due', 'canceled', 'unpaid', 'paused')),

  -- The `crm_pharma` line. All NULL together when the subscription has none — an ERP-only
  -- subscription, or a company that dropped the CRM — which is a fact the access rule reads.
  crm_item_id             text CHECK (crm_item_id IS NULL OR crm_item_id ~ '^si_[A-Za-z0-9]{1,250}$'),
  crm_price_id            text CHECK (crm_price_id IS NULL OR length(crm_price_id) BETWEEN 1 AND 255),
  crm_lookup_key          text CHECK (crm_lookup_key IS NULL OR length(crm_lookup_key) BETWEEN 1 AND 200),
  crm_band                text CHECK (crm_band IS NULL OR crm_band IN ('u10', 'u25', 'u50', 'u100', 'u200', 'quoted')),
  crm_interval            text CHECK (crm_interval IS NULL OR crm_interval IN ('month', 'year')),
  -- The band's cap when the line was recorded. NULL for an uncapped quoted line.
  crm_max_users           integer CHECK (crm_max_users IS NULL OR crm_max_users > 0),
  crm_line_period_end     timestamptz,

  current_period_end      timestamptz,
  trial_end               timestamptz,

  -- When access stopped being full: a cancellation's own instant, or the event's for `past_due`
  -- and `unpaid`. The EARLIEST is kept while the company stays lapsed and it is cleared when the
  -- company is healthy again — CrossEngin ADR-0530's rule, so the two products count the same
  -- fourteen days from the same moment.
  lapsed_at               timestamptz,

  -- When Stripe described this subscription: the event's `created`, or the moment a read was
  -- answered. The upsert refuses an older one, because Stripe does not promise delivery order and
  -- a late `past_due` must not overwrite the `active` that came after it.
  stripe_event_at         timestamptz NOT NULL,
  updated_at              timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT billing_account_line_is_whole CHECK (
    (crm_item_id IS NULL) = (crm_band IS NULL)
    AND (crm_item_id IS NULL) = (crm_interval IS NULL)
    AND (crm_item_id IS NOT NULL OR crm_max_users IS NULL)
  ),
  -- A listed band carries exactly its own cap (the accepted model's table, which
  -- packages/billing/src/catalog.ts states and its test pins); only `quoted` takes the price's.
  CONSTRAINT billing_account_cap_matches_band CHECK (
    crm_band IS NULL OR crm_band = 'quoted'
    OR crm_max_users = CASE crm_band WHEN 'u10' THEN 10 WHEN 'u25' THEN 25 WHEN 'u50' THEN 50
                                     WHEN 'u100' THEN 100 WHEN 'u200' THEN 200 END
  ),
  CONSTRAINT billing_account_lapse_is_a_lapsed_status CHECK (
    lapsed_at IS NULL OR subscription_status IN ('past_due', 'canceled', 'unpaid')
  )
);

SELECT crm.apply_tenant_isolation('crm.billing_account');

-- ---------------------------------------------------------------------------------------------
-- 2. The step that gives a company its CRM line
-- ---------------------------------------------------------------------------------------------
--
-- A company is provisioned by hand (`INSERT INTO crm.tenant`, deploy/README.md), so provisioning
-- cannot wait on Stripe and must not fail because of it. The scheduler's `billing_trial` job
-- ensures one row here per active tenant and carries it to `started` or `adopted`, retrying with
-- backoff; nothing about a company's sign-in or its data depends on it.

CREATE TABLE crm.billing_trial_start (
  tenant_id               uuid PRIMARY KEY REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,

  -- pending            nothing in Stripe yet (or nothing this row knows of)
  -- customer_created   the customer exists; the subscription step has not landed
  -- started            the CRM line exists in Stripe because this row put it there
  -- adopted            the company's subscription already carried a CRM line; nothing was created
  status                  text NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'customer_created', 'started', 'adopted')),
  -- How it started: a new trialing subscription, or an item added to the one the company had.
  outcome                 text CHECK (outcome IS NULL OR outcome IN ('new_subscription', 'added_to_subscription', 'adopted_existing')),

  stripe_customer_id      text CHECK (stripe_customer_id IS NULL OR stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  stripe_subscription_id  text CHECK (stripe_subscription_id IS NULL OR stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),

  attempts                integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error              text CHECK (last_error IS NULL OR length(last_error) BETWEEN 1 AND 1000),
  next_attempt_at         timestamptz NOT NULL DEFAULT now(),

  created_at              timestamptz NOT NULL DEFAULT now(),
  started_at              timestamptz,
  updated_at              timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT billing_trial_start_done_has_ids CHECK (
    status NOT IN ('started', 'adopted')
    OR (stripe_customer_id IS NOT NULL AND stripe_subscription_id IS NOT NULL AND started_at IS NOT NULL AND outcome IS NOT NULL)
  ),
  CONSTRAINT billing_trial_start_customer_step CHECK (
    status <> 'customer_created' OR stripe_customer_id IS NOT NULL
  )
);

CREATE INDEX idx_billing_trial_start_due ON crm.billing_trial_start (tenant_id, next_attempt_at)
  WHERE status IN ('pending', 'customer_created');

SELECT crm.apply_tenant_isolation('crm.billing_trial_start');

-- ---------------------------------------------------------------------------------------------
-- 3. Who is counted
-- ---------------------------------------------------------------------------------------------
--
-- A CRM user is an ENABLED login that can sign in: a rep, a manager or an administrator, which in
-- this schema are all `crm.rep_profile` rows. Enabled is `status = 'active'` — an administrator's
-- "disable" sets `suspended`, and a departed rep never comes back. Can sign in is any of the three
-- ways in ADR-0007 left: a CRM login (email, password or passkey), a linked company SSO identity,
-- or a subject from the deployment's external identity provider (anything not minted `crm:`).
--
-- The CRM's connection to the ERP is `crm.erp_service_principal`, which is not a rep profile, so
-- it is never counted. Under the caller's tenant context, like every other read: RLS confines it.

CREATE OR REPLACE FUNCTION crm.billable_user_count()
RETURNS integer
LANGUAGE sql STABLE AS $$
  SELECT count(*)::integer
    FROM crm.rep_profile r
   WHERE r.status = 'active'
     AND (r.subject NOT LIKE 'crm:%'
          OR EXISTS (SELECT 1 FROM crm.rep_login l WHERE l.tenant_id = r.tenant_id AND l.rep_profile_id = r.id)
          OR EXISTS (SELECT 1 FROM crm.rep_sso_identity i WHERE i.tenant_id = r.tenant_id AND i.rep_profile_id = r.id));
$$;

-- ---------------------------------------------------------------------------------------------
-- 4. The shared lists (0104's composing pattern: never restate, never drop)
-- ---------------------------------------------------------------------------------------------

DO $$
DECLARE
  merged text[];
BEGIN
  SELECT array_agg(k ORDER BY ord) INTO merged
    FROM (SELECT k, min(ord) AS ord
            FROM unnest(crm.notification_kinds() || ARRAY['billing_band_changed']) WITH ORDINALITY AS u(k, ord)
           GROUP BY k) d;
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION crm.notification_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT %L::text[] $f$',
    merged);

  SELECT array_agg(k ORDER BY ord) INTO merged
    FROM (SELECT k, min(ord) AS ord
            FROM unnest(crm.scheduled_jobs() || ARRAY['billing_trial', 'billing_reconcile']) WITH ORDINALITY AS u(k, ord)
           GROUP BY k) d;
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION crm.scheduled_jobs() RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT %L::text[] $f$',
    merged);

  IF 'billing_band_changed' <> ALL (crm.notification_kinds()) THEN
    RAISE EXCEPTION 'crm.notification_kinds() lost billing_band_changed';
  END IF;
  IF 'billing_trial' <> ALL (crm.scheduled_jobs()) OR 'billing_reconcile' <> ALL (crm.scheduled_jobs()) THEN
    RAISE EXCEPTION 'crm.scheduled_jobs() lost a billing job';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 5. What a tenant erasure does with them
-- ---------------------------------------------------------------------------------------------
-- Both erased. Stripe holds the invoices and the subscription history, which are the records a
-- tax authority asks for; these rows are this CRM's projection of them, and the trial step is
-- bookkeeping about a call this CRM made.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('billing_account', 'erase', NULL, NULL, NULL, NULL, 'crm:0120', now()),
       ('billing_trial_start', 'erase', NULL, NULL, NULL, NULL, 'crm:0120', now())
ON CONFLICT (table_name) DO NOTHING;
