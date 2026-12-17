-- 0121_the_first_crm_month_is_free.sql
--
-- The first CRM month is free for a company that adds the CRM to a subscription it already pays
-- for (docs/ADR-0011). Until now a company whose ERP subscription was ACTIVE got the `crm_pharma`
-- item added unprorated when monthly — free until the subscription's own renewal, anything from a
-- day to a month — and prorated at once when annual, with no free time at all. A new company gets a
-- 30-day trial; an existing customer now gets the same thirty days, by one rule for both intervals.
--
-- Stripe trials a subscription, never one item, so the thirty days are made of three things the CRM
-- does to the company's one subscription, and this row is how it remembers doing them:
--
--   1. the item is added UNPRORATED, carrying the restricted 100%-off coupon
--      `crossengin_crm_pharma_first_month_free` as an item-level discount — so a renewal inside the
--      thirty days bills the CRM line nothing, and a band move inside them (also unprorated)
--      charges nothing;
--   2. a $0 invoice — the free month's receipt — names the thirty days on the company's invoices;
--   3. when the thirty days end, the discount is removed and the rest of the current period is
--      invoiced at the band the line then has, by Stripe's own proration arithmetic.
--
-- `granted_at`/`free_until` are fixed when the row is promised, BEFORE the item is added, so a retry
-- re-sends the same request under the same idempotency key.

CREATE TABLE crm.billing_free_month (
  tenant_id               uuid PRIMARY KEY REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,

  -- promised  the row is written and the item may not exist yet
  -- granted   the item exists with the free month's discount
  -- settled   the free month ended: the discount is gone and the rest of the period was invoiced
  -- ended     the free month ended with nothing to invoice — the subscription or the line is gone
  status                  text NOT NULL DEFAULT 'promised'
                            CHECK (status IN ('promised', 'granted', 'settled', 'ended')),

  stripe_subscription_id  text NOT NULL CHECK (stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),
  stripe_item_id          text CHECK (stripe_item_id IS NULL OR stripe_item_id ~ '^si_[A-Za-z0-9]{1,250}$'),
  -- The interval of the company's subscription when the CRM joined it: month or year.
  billing_interval        text NOT NULL CHECK (billing_interval IN ('month', 'year')),

  granted_at              timestamptz NOT NULL,
  free_until              timestamptz NOT NULL,

  -- The free month's $0 invoice. NULL until it is issued.
  receipt_invoice_id      text CHECK (receipt_invoice_id IS NULL OR receipt_invoice_id ~ '^in_[A-Za-z0-9]{1,250}$'),
  -- The invoice for the rest of the period after the free month, and what it charged (US cents).
  charge_invoice_id       text CHECK (charge_invoice_id IS NULL OR charge_invoice_id ~ '^in_[A-Za-z0-9]{1,250}$'),
  charged_cents           integer CHECK (charged_cents IS NULL OR charged_cents >= 0),
  charged_from            timestamptz,
  charged_until           timestamptz,
  -- Why a settlement charged nothing, or how it ended.
  settlement_note         text CHECK (settlement_note IS NULL OR length(settlement_note) BETWEEN 1 AND 500),
  settled_at              timestamptz,

  attempts                integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error              text CHECK (last_error IS NULL OR length(last_error) BETWEEN 1 AND 1000),
  next_attempt_at         timestamptz NOT NULL DEFAULT now(),

  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT billing_free_month_is_thirty_days CHECK (free_until > granted_at AND free_until <= granted_at + interval '31 days'),
  CONSTRAINT billing_free_month_granted_has_item CHECK (status = 'promised' OR stripe_item_id IS NOT NULL),
  CONSTRAINT billing_free_month_settled_is_whole CHECK (
    status NOT IN ('settled', 'ended')
    OR (settled_at IS NOT NULL AND (charge_invoice_id IS NOT NULL OR settlement_note IS NOT NULL))
  ),
  CONSTRAINT billing_free_month_charge_is_whole CHECK (
    (charged_cents IS NULL) = (charged_from IS NULL) AND (charged_cents IS NULL) = (charged_until IS NULL)
  )
);

CREATE INDEX idx_billing_free_month_open ON crm.billing_free_month (tenant_id, next_attempt_at)
  WHERE status IN ('promised', 'granted');

SELECT crm.apply_tenant_isolation('crm.billing_free_month');

-- Erased with the tenant: Stripe holds the invoices; this is the CRM's note of what it asked for.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('billing_free_month', 'erase', NULL, NULL, NULL, NULL, 'crm:0121', now())
ON CONFLICT (table_name) DO NOTHING;
