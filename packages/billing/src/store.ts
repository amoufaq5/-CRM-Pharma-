import type { PoolClient } from "pg";

import { isSubscriptionStatus, type BillingSnapshot, type CrmLine, type TrialStepState } from "./access.js";
import type { BillingInterval, UserBandId } from "./catalog.js";

/**
 * The CRM's billing rows. Every function runs in the caller's transaction, under the caller's
 * tenant context (`withTenantContext`), which is what confines it: both tables are under RLS.
 */

interface AccountRow {
  tenant_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string;
  subscription_status: string;
  crm_item_id: string | null;
  crm_price_id: string | null;
  crm_lookup_key: string | null;
  crm_band: string | null;
  crm_interval: string | null;
  crm_max_users: number | null;
  crm_line_period_end: Date | null;
  current_period_end: Date | null;
  trial_end: Date | null;
  lapsed_at: Date | null;
  stripe_event_at: Date;
}

function isoOrNull(d: Date | null): string | null {
  return d === null ? null : d.toISOString();
}

function rowToSnapshot(r: AccountRow): BillingSnapshot {
  const crmLine: CrmLine | null =
    r.crm_item_id === null || r.crm_band === null || r.crm_interval === null
      ? null
      : {
          itemId: r.crm_item_id,
          priceId: r.crm_price_id,
          lookupKey: r.crm_lookup_key,
          band: r.crm_band as UserBandId,
          interval: r.crm_interval as BillingInterval,
          maxUsers: r.crm_max_users,
          currentPeriodEnd: isoOrNull(r.crm_line_period_end),
        };
  return {
    tenantId: r.tenant_id,
    stripeCustomerId: r.stripe_customer_id,
    stripeSubscriptionId: r.stripe_subscription_id,
    // The CHECK admits exactly the eight statuses, so this narrowing cannot fail on a stored row.
    status: isSubscriptionStatus(r.subscription_status) ? r.subscription_status : "incomplete",
    crmLine,
    currentPeriodEnd: isoOrNull(r.current_period_end),
    trialEnd: isoOrNull(r.trial_end),
    lapsedAt: isoOrNull(r.lapsed_at),
    observedAt: r.stripe_event_at.toISOString(),
  };
}

export async function readBillingAccount(tx: PoolClient, tenantId: string): Promise<BillingSnapshot | null> {
  const { rows } = await tx.query<AccountRow>(
    `SELECT tenant_id::text AS tenant_id, stripe_customer_id, stripe_subscription_id, subscription_status,
            crm_item_id, crm_price_id, crm_lookup_key, crm_band, crm_interval, crm_max_users,
            crm_line_period_end, current_period_end, trial_end, lapsed_at, stripe_event_at
       FROM crm.billing_account WHERE tenant_id = $1`,
    [tenantId],
  );
  const r = rows[0];
  return r === undefined ? null : rowToSnapshot(r);
}

export type RecordOutcome =
  /** The row now holds this snapshot. */
  | "written"
  /** The row already held a newer description of the subscription; nothing changed. */
  | "older_than_stored"
  /**
   * The snapshot is of a different subscription that has ended, while the row holds a live one: a
   * company that moved to a new subscription and then saw its old one canceled. Not a lapse.
   */
  | "superseded_subscription";

/**
 * Writes a snapshot, unless the row already holds a newer one (Stripe does not promise delivery
 * order) or the snapshot is the ended predecessor of the subscription the row holds.
 *
 * The lapse is kept as the EARLIEST while the company stays lapsed and cleared when it is healthy
 * again, in the statement itself, so two events racing cannot leave a later lapse over an earlier.
 */
export async function recordSnapshot(tx: PoolClient, s: BillingSnapshot): Promise<RecordOutcome> {
  const line = s.crmLine;
  const { rows } = await tx.query<{ written: boolean; superseded: boolean }>(
    `WITH prior AS (
       SELECT stripe_subscription_id, subscription_status, stripe_event_at
         FROM crm.billing_account WHERE tenant_id = $1
     ),
     verdict AS (
       SELECT EXISTS (
                SELECT 1 FROM prior
                 WHERE prior.stripe_subscription_id <> $3
                   AND prior.subscription_status IN ('trialing', 'active', 'past_due', 'unpaid')
                   AND $4 IN ('canceled', 'incomplete_expired')
              ) AS superseded
     ),
     upserted AS (
       INSERT INTO crm.billing_account AS a
         (tenant_id, stripe_customer_id, stripe_subscription_id, subscription_status,
          crm_item_id, crm_price_id, crm_lookup_key, crm_band, crm_interval, crm_max_users, crm_line_period_end,
          current_period_end, trial_end, lapsed_at, stripe_event_at, updated_at)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, now()
         FROM verdict WHERE NOT verdict.superseded
       ON CONFLICT (tenant_id) DO UPDATE SET
         stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, a.stripe_customer_id),
         stripe_subscription_id = EXCLUDED.stripe_subscription_id,
         subscription_status = EXCLUDED.subscription_status,
         crm_item_id = EXCLUDED.crm_item_id,
         crm_price_id = EXCLUDED.crm_price_id,
         crm_lookup_key = EXCLUDED.crm_lookup_key,
         crm_band = EXCLUDED.crm_band,
         crm_interval = EXCLUDED.crm_interval,
         crm_max_users = EXCLUDED.crm_max_users,
         crm_line_period_end = EXCLUDED.crm_line_period_end,
         current_period_end = EXCLUDED.current_period_end,
         trial_end = EXCLUDED.trial_end,
         -- Earliest while lapsed, cleared when healthy; a different subscription starts its own count.
         lapsed_at = CASE
           WHEN EXCLUDED.lapsed_at IS NULL THEN NULL
           WHEN a.lapsed_at IS NULL OR a.stripe_subscription_id <> EXCLUDED.stripe_subscription_id THEN EXCLUDED.lapsed_at
           ELSE LEAST(a.lapsed_at, EXCLUDED.lapsed_at)
         END,
         stripe_event_at = EXCLUDED.stripe_event_at,
         updated_at = now()
       WHERE EXCLUDED.stripe_event_at >= a.stripe_event_at
       RETURNING 1
     )
     SELECT EXISTS (SELECT 1 FROM upserted) AS written, (SELECT superseded FROM verdict) AS superseded`,
    [
      s.tenantId,
      s.stripeCustomerId,
      s.stripeSubscriptionId,
      s.status,
      line?.itemId ?? null,
      line?.priceId ?? null,
      line?.lookupKey ?? null,
      line?.band ?? null,
      line?.interval ?? null,
      line?.maxUsers ?? null,
      line?.currentPeriodEnd ?? null,
      s.currentPeriodEnd,
      s.trialEnd,
      s.lapsedAt,
      s.observedAt,
    ],
  );
  const r = rows[0]!;
  if (r.superseded) return "superseded_subscription";
  return r.written ? "written" : "older_than_stored";
}

// ---- the trial step -----------------------------------------------------------------------------

export interface TrialStep {
  readonly tenantId: string;
  readonly status: Exclude<TrialStepState, "absent">;
  readonly outcome: "new_subscription" | "added_to_subscription" | "adopted_existing" | null;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string | null;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly nextAttemptAt: string;
  readonly createdAt: string;
  readonly startedAt: string | null;
}

interface TrialRow {
  tenant_id: string;
  status: TrialStep["status"];
  outcome: TrialStep["outcome"];
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  attempts: number;
  last_error: string | null;
  next_attempt_at: Date;
  created_at: Date;
  started_at: Date | null;
}

const TRIAL_COLUMNS =
  "tenant_id::text AS tenant_id, status, outcome, stripe_customer_id, stripe_subscription_id, attempts, last_error, next_attempt_at, created_at, started_at";

function trialFromRow(r: TrialRow): TrialStep {
  return {
    tenantId: r.tenant_id,
    status: r.status,
    outcome: r.outcome,
    stripeCustomerId: r.stripe_customer_id,
    stripeSubscriptionId: r.stripe_subscription_id,
    attempts: r.attempts,
    lastError: r.last_error,
    nextAttemptAt: r.next_attempt_at.toISOString(),
    createdAt: r.created_at.toISOString(),
    startedAt: isoOrNull(r.started_at),
  };
}

export async function readTrialStep(tx: PoolClient, tenantId: string): Promise<TrialStep | null> {
  const { rows } = await tx.query<TrialRow>(`SELECT ${TRIAL_COLUMNS} FROM crm.billing_trial_start WHERE tenant_id = $1`, [tenantId]);
  const r = rows[0];
  return r === undefined ? null : trialFromRow(r);
}

/** Ensure semantics: a company gets its row the first time the scheduler sees it, and only once. */
export async function ensureTrialStep(tx: PoolClient, tenantId: string, now: Date): Promise<TrialStep> {
  // Due at once, by the caller's clock (the column's default is the database's, which a test clock
  // or a skewed host would disagree with).
  await tx.query(
    `INSERT INTO crm.billing_trial_start (tenant_id, next_attempt_at) VALUES ($1, $2) ON CONFLICT (tenant_id) DO NOTHING`,
    [tenantId, now],
  );
  return (await readTrialStep(tx, tenantId))!;
}

export async function markTrialCustomer(tx: PoolClient, tenantId: string, customerId: string): Promise<void> {
  await tx.query(
    `UPDATE crm.billing_trial_start
        SET stripe_customer_id = $2,
            status = CASE WHEN status = 'pending' THEN 'customer_created' ELSE status END,
            updated_at = now()
      WHERE tenant_id = $1 AND status IN ('pending', 'customer_created')`,
    [tenantId, customerId],
  );
}

export async function markTrialDone(
  tx: PoolClient,
  tenantId: string,
  input: {
    readonly status: "started" | "adopted";
    readonly outcome: "new_subscription" | "added_to_subscription" | "adopted_existing";
    readonly customerId: string;
    readonly subscriptionId: string;
    readonly at: Date;
  },
): Promise<void> {
  await tx.query(
    `UPDATE crm.billing_trial_start
        SET status = $2, outcome = $3, stripe_customer_id = $4, stripe_subscription_id = $5,
            started_at = $6, last_error = NULL, updated_at = now()
      WHERE tenant_id = $1 AND status IN ('pending', 'customer_created')`,
    [tenantId, input.status, input.outcome, input.customerId, input.subscriptionId, input.at],
  );
}

/** A failed attempt: counted, the reason kept (bounded), and the next attempt pushed out. */
export async function markTrialFailed(tx: PoolClient, tenantId: string, error: string, nextAttemptAt: Date, countAttempt = true): Promise<void> {
  await tx.query(
    `UPDATE crm.billing_trial_start
        SET attempts = attempts + $4, last_error = $2, next_attempt_at = $3, updated_at = now()
      WHERE tenant_id = $1 AND status IN ('pending', 'customer_created')`,
    [tenantId, error.slice(0, 1000) || "unknown error", nextAttemptAt, countAttempt ? 1 : 0],
  );
}

// ---- who is counted -----------------------------------------------------------------------------

/** Enabled CRM logins that can sign in, by `crm.billable_user_count()` (0120). */
export async function countBillableUsers(tx: PoolClient): Promise<number> {
  const { rows } = await tx.query<{ n: number }>("SELECT crm.billable_user_count() AS n");
  return rows[0]?.n ?? 0;
}

/** The administrators' first sign-in email, for a new Stripe customer's contact. Null when nobody has one. */
export async function administratorEmail(tx: PoolClient, tenantId: string): Promise<string | null> {
  const { rows } = await tx.query<{ email: string }>(
    `SELECT l.email FROM crm.role_holders('administrator') h
       JOIN crm.rep_login l ON l.tenant_id = $1 AND l.rep_profile_id = h.rep_profile_id
      ORDER BY h.valid_from, l.email LIMIT 1`,
    [tenantId],
  );
  return rows[0]?.email ?? null;
}

/** The company's display name, from the registry (readable without a tenant context, by 0009). */
export async function tenantDisplayName(tx: PoolClient, tenantId: string): Promise<string | null> {
  const { rows } = await tx.query<{ display_name: string }>("SELECT display_name FROM crm.tenant WHERE tenant_id = $1", [tenantId]);
  return rows[0]?.display_name ?? null;
}

// ---- the free first month (0121, docs/ADR-0011) ---------------------------------------------------

export const FREE_MONTH_STATUSES = ["promised", "granted", "settled", "ended"] as const;
export type FreeMonthStatus = (typeof FREE_MONTH_STATUSES)[number];

export interface FreeMonth {
  readonly tenantId: string;
  readonly status: FreeMonthStatus;
  readonly subscriptionId: string;
  readonly itemId: string | null;
  readonly interval: BillingInterval;
  readonly grantedAt: string;
  readonly freeUntil: string;
  readonly receiptInvoiceId: string | null;
  readonly chargeInvoiceId: string | null;
  readonly chargedCents: number | null;
  readonly chargedFrom: string | null;
  readonly chargedUntil: string | null;
  readonly settlementNote: string | null;
  readonly settledAt: string | null;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly nextAttemptAt: string;
}

interface FreeMonthRow {
  tenant_id: string;
  status: FreeMonthStatus;
  stripe_subscription_id: string;
  stripe_item_id: string | null;
  billing_interval: BillingInterval;
  granted_at: Date;
  free_until: Date;
  receipt_invoice_id: string | null;
  charge_invoice_id: string | null;
  charged_cents: number | null;
  charged_from: Date | null;
  charged_until: Date | null;
  settlement_note: string | null;
  settled_at: Date | null;
  attempts: number;
  last_error: string | null;
  next_attempt_at: Date;
}

const FREE_MONTH_COLUMNS =
  "tenant_id::text AS tenant_id, status, stripe_subscription_id, stripe_item_id, billing_interval, granted_at, free_until, " +
  "receipt_invoice_id, charge_invoice_id, charged_cents, charged_from, charged_until, settlement_note, settled_at, " +
  "attempts, last_error, next_attempt_at";

function freeMonthFromRow(r: FreeMonthRow): FreeMonth {
  return {
    tenantId: r.tenant_id,
    status: r.status,
    subscriptionId: r.stripe_subscription_id,
    itemId: r.stripe_item_id,
    interval: r.billing_interval,
    grantedAt: r.granted_at.toISOString(),
    freeUntil: r.free_until.toISOString(),
    receiptInvoiceId: r.receipt_invoice_id,
    chargeInvoiceId: r.charge_invoice_id,
    chargedCents: r.charged_cents,
    chargedFrom: isoOrNull(r.charged_from),
    chargedUntil: isoOrNull(r.charged_until),
    settlementNote: r.settlement_note,
    settledAt: isoOrNull(r.settled_at),
    attempts: r.attempts,
    lastError: r.last_error,
    nextAttemptAt: r.next_attempt_at.toISOString(),
  };
}

export async function readFreeMonth(tx: PoolClient, tenantId: string): Promise<FreeMonth | null> {
  const { rows } = await tx.query<FreeMonthRow>(`SELECT ${FREE_MONTH_COLUMNS} FROM crm.billing_free_month WHERE tenant_id = $1`, [tenantId]);
  const r = rows[0];
  return r === undefined ? null : freeMonthFromRow(r);
}

/**
 * Promises a company its free month BEFORE the item is added, so an attempt that added the item
 * and stopped before recording it is recognised by the next one. The dates are provisional until
 * the grant, which takes them from the item Stripe created. A row that already exists is kept: the
 * free month is given once per company.
 */
export async function promiseFreeMonth(
  tx: PoolClient,
  input: { readonly tenantId: string; readonly subscriptionId: string; readonly interval: BillingInterval; readonly grantedAt: Date; readonly freeUntil: Date },
): Promise<FreeMonth> {
  await tx.query(
    `INSERT INTO crm.billing_free_month (tenant_id, stripe_subscription_id, billing_interval, granted_at, free_until, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5, $4) ON CONFLICT (tenant_id) DO NOTHING`,
    [input.tenantId, input.subscriptionId, input.interval, input.grantedAt, input.freeUntil],
  );
  return (await readFreeMonth(tx, input.tenantId))!;
}

/** The item exists in Stripe with the free month's discount. */
export async function markFreeMonthGranted(
  tx: PoolClient,
  tenantId: string,
  input: { readonly subscriptionId: string; readonly itemId: string; readonly grantedAt: Date; readonly freeUntil: Date; readonly at: Date },
): Promise<void> {
  // Due at once by the caller's clock, for the receipt (the database's would disagree with a test
  // clock or a skewed host).
  await tx.query(
    `UPDATE crm.billing_free_month
        SET status = 'granted', stripe_subscription_id = $2, stripe_item_id = $3, granted_at = $4, free_until = $5,
            next_attempt_at = $6, attempts = 0, last_error = NULL, updated_at = now()
      WHERE tenant_id = $1 AND status = 'promised'`,
    [tenantId, input.subscriptionId, input.itemId, input.grantedAt, input.freeUntil, input.at],
  );
}

export async function markFreeMonthReceipt(tx: PoolClient, tenantId: string, invoiceId: string): Promise<void> {
  await tx.query(
    `UPDATE crm.billing_free_month SET receipt_invoice_id = $2, updated_at = now()
      WHERE tenant_id = $1 AND receipt_invoice_id IS NULL`,
    [tenantId, invoiceId],
  );
}

/** Remembers the settlement's invoice as soon as Stripe made it, so a retry finishes that one. */
export async function markFreeMonthChargeInvoice(tx: PoolClient, tenantId: string, invoiceId: string): Promise<void> {
  await tx.query(
    `UPDATE crm.billing_free_month SET charge_invoice_id = $2, updated_at = now()
      WHERE tenant_id = $1 AND charge_invoice_id IS NULL AND status = 'granted'`,
    [tenantId, invoiceId],
  );
}

export async function markFreeMonthSettled(
  tx: PoolClient,
  tenantId: string,
  input:
    | { readonly status: "settled"; readonly invoiceId: string | null; readonly cents: number; readonly from: Date; readonly until: Date; readonly note: string | null; readonly at: Date }
    | { readonly status: "ended"; readonly note: string; readonly at: Date },
): Promise<void> {
  if (input.status === "settled") {
    await tx.query(
      `UPDATE crm.billing_free_month
          SET status = 'settled', charge_invoice_id = COALESCE($2, charge_invoice_id), charged_cents = $3,
              charged_from = $4, charged_until = $5, settlement_note = $6, settled_at = $7, last_error = NULL, updated_at = now()
        WHERE tenant_id = $1 AND status IN ('promised', 'granted')`,
      [tenantId, input.invoiceId, input.cents, input.from, input.until, input.note, input.at],
    );
    return;
  }
  await tx.query(
    `UPDATE crm.billing_free_month
        SET status = 'ended', settlement_note = $2, settled_at = $3, last_error = NULL, updated_at = now()
      WHERE tenant_id = $1 AND status IN ('promised', 'granted')`,
    [tenantId, input.note.slice(0, 500), input.at],
  );
}

/** A failed pass: counted, the reason kept (bounded), and the next attempt pushed out. */
export async function markFreeMonthFailed(tx: PoolClient, tenantId: string, error: string, nextAttemptAt: Date, countAttempt = true): Promise<void> {
  await tx.query(
    `UPDATE crm.billing_free_month
        SET attempts = attempts + $4, last_error = $2, next_attempt_at = $3, updated_at = now()
      WHERE tenant_id = $1 AND status IN ('promised', 'granted')`,
    [tenantId, error.slice(0, 1000) || "unknown error", nextAttemptAt, countAttempt ? 1 : 0],
  );
}

/**
 * Serialises the free month's settlement with a band move for the same company, across processes
 * (the API's login hook and the scheduler): held for the transaction, so whichever runs second sees
 * what the first did — a move never lands unprorated on a line that was just settled.
 */
export async function lockFreeMonth(tx: PoolClient, tenantId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('crm.billing_free_month:' || $1, 0))", [tenantId]);
}
