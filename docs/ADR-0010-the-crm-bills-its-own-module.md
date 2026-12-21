# ADR-0010: The CRM bills its own module of the company's subscription

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-17) |
| **Date** | 2026-12-17 |
| **Implements** | CrossEngin's accepted subscription model (CrossEngin ADR-0524 – ADR-0526: per company, per module, per month in USD, bands, trial, grace), for the `crm_pharma` module |
| **Related** | ADR-0001 (integration architecture), ADR-0002 (the CRM is an ERP agent and holds no ERP client in its API), ADR-0006 (the phone app and its outbox), ADR-0007 (the CRM signs its own people in) |
| **Migration** | `0120_the_crm_bills_its_own_module.sql` |
| **Verified** | `scripts/verify-billing-live.sh`: the real API and scheduler binaries as `crm_app` on PostgreSQL 16, the real field app in Chromium at 390px, Stripe replaced by a local stand-in reached through `STRIPE_API_BASE_URL` |

The ERP sells and bills its modules through Stripe. The Pharma CRM is one of those modules
(`crm_pharma`), and until now it neither knew whether a company had bought it nor counted the
people it was being paid for. This records how it does both.

The accepted model, restated only where the CRM acts on it: a company pays per module per month;
the CRM's bands are u10 $199, u25 $399, u50 $699, u100 $1,199, u200 $1,990, and over 200 is
quoted; annual is ten months; a 30-day trial at up to 10 users with no card; non-profits 30% off
(a Stripe coupon, nothing the CRM computes); a CRM user is an **enabled login that can sign in**;
going over a band moves the company up at once, prorated, and tells its administrators — nobody is
refused for it; going under moves it down at renewal; `trialing` and `active` are full access;
`past_due`, `canceled` and `unpaid` are read-only for 14 days from the lapse and then blocked; one
Stripe customer and one subscription per company, one item per module.

---

## 1. Where the CRM learns what a company has bought: its own Stripe webhook

### Decision

The CRM has **its own Stripe webhook endpoint**, `POST /v1/billing/stripe/webhook`, signed with
its own endpoint secret, and keeps what it learns in `crm.billing_account` — one row per company,
holding the subscription's status and **only the `crm_pharma` line** of it. The ERP's
`erp_core` line on the same subscription is never read into the row.

### Why not ask the ERP

- **The CRM's API holds no ERP client, by rule** (ADR-0002; pinned by
  `erp-isolation.contract.test.ts`). The gate that decides access runs on every API request, so it
  would need one.
- **The ERP will not answer it.** The CRM reaches the ERP as an *agent*, and the ERP's agent gate
  refuses every non-entity route to an agent (`agent_person_only`) — `GET /v1/meta/billing`
  included.
- **An ERP outage must not lock a pharma company's reps out of the CRM** (or let them in after
  they stopped paying). Stripe is the one source of truth both products read; reading it directly
  means the two can only disagree for the time a webhook takes.

### What makes the stored row trustworthy

- **Signature first.** `verifyStripeSignature` (HMAC-SHA256 over `t.payload`, 300s tolerance,
  every `v1` candidate compared in constant time). An unsigned or wrongly signed event is 422 and
  changes nothing. The route exists **only when billing is on**, and is public by design (Stripe
  carries no session).
- **An older event cannot overwrite a newer one.** Stripe does not promise delivery order. The
  upsert carries `WHERE EXCLUDED.stripe_event_at >= billing_account.stripe_event_at`, keyed on the
  event's `created`; a late `past_due` arriving after the `active` that superseded it is answered
  200 and not applied.
- **The lapse is the earliest.** `lapsed_at` is stamped when a status becomes `past_due`,
  `canceled` or `unpaid` (a cancellation uses its own `ended_at`/`canceled_at`), kept at its
  earliest while the company stays lapsed (`LEAST`), and cleared when it is healthy again — the
  ERP's rule, so both products count the same fourteen days from the same moment.
- **A superseded subscription is not a lapse.** An `ended` event for a subscription that is not
  the one recorded for the company changes nothing.
- **Which company.** The subscription's metadata names it: `crm_tenant_id`, else `erp_tenant_id`,
  else `tenant_id`. If they disagree the event is refused rather than guessed at.
- **Which line.** A price is the CRM's when its lookup key is
  `crossengin_crm_pharma_<band>_<month|year>` or its metadata says `crossengin_module = crm_pharma`
  — the vocabulary the ERP's `stripe-catalog` creates. The band's cap comes from the catalog
  (`crossengin_max_users` only for a quoted price), and the price's recurring interval, not the
  lookup key, decides month or year.

The access rule (`decideAccess`, pure, in `@crm/billing`) is then:

| Recorded | Access |
|---|---|
| no row, and the trial step is still making the line | full (`provisioning`) |
| no row, nothing being made | blocked (`crm_not_subscribed`) |
| `trialing`, `active` with a CRM line | full |
| `past_due` / `canceled` / `unpaid`, within 14 days of the lapse | read-only (`lapsed_read_only`) |
| the same, 14 days or more after it | blocked (`grace_expired`) |
| any other status (`incomplete`, `paused`, …) | blocked (`not_active`) |
| a live subscription with **no** CRM line, and the trial step has finished | blocked (`crm_not_subscribed`) |

The decision is cached 10 seconds per company in the API, and dropped when a webhook for that
company is applied.

## 2. Linking a CRM company to a Stripe customer

Every CRM `tenant_id` **is** the ERP tenant id (deploy/README.md, provisioning), so the link is
metadata, not a mapping table:

- The CRM writes **`crm_tenant_id`** on the customer and the subscription **beside** the ERP's
  `erp_tenant_id` (and the subscription's `tenant_id`, which the ERP's webhook attributes by).
- The CRM **adds a `crm_pharma` item to the company's existing ERP subscription** rather than
  creating a second customer. It finds the customer by `crm_tenant_id`, then by `erp_tenant_id`.
- A **CRM-only company** — one the ERP has not sold anything to — is allowed: the CRM creates the
  one customer and the one subscription itself, with all three keys, so that when the ERP later
  sells it ERP Core it can find this subscription (see *What the ERP should change*).

## 3. Enforcement, only when configured

`CRM_BILLING=on` turns it on. Off (the default), there is no webhook route, no gate, no jobs, and
the two status routes answer `{configured: false}` — today's behaviour exactly. On, the API
refuses to start without `CRM_STRIPE_WEBHOOK_SECRET`; a missing Stripe API key is allowed and
reported (§5).

When on, the gate runs **after authentication and before routing** on every request, except the
paths a lapsed company still needs: `/v1/billing/*`, `/v1/admin/billing*`, `/v1/auth/*`, `/v1/me`,
`/v1/me/devices*`, `/v1/me/roles` and `/v1/notifications*`. A refusal is `402` as an RFC 9457
problem document:

- `subscription-read-only` — any write (POST/PUT/PATCH/DELETE) while read-only; reads pass.
- `subscription-blocked` — everything while blocked.

Each carries a `billing` extension (`access`, `reason`, `status`, `graceEndsAt`) so a client builds
its banner from the refusal without another request.

**The phone.** `@crm/client`'s outbox has a fourth disposition, **hold**: a `402` subscription
refusal keeps the row `pending`, does **not** count an attempt, and holds the **whole** queue for
five minutes rather than letting the next row meet the same refusal. Nothing is discarded or moved
to *rejected* — a rep's visits recorded while the company is behind are sent when it pays. The
field app shows a banner on every signed-in screen (EN and AR; read-only names the day reads stop,
blocked says so; an administrator is pointed at Billing, a rep is told to ask one), polls the
status every minute while lapsed and every 15 minutes otherwise, and **the moment it is full again
revives the held queue** at once. The hold is remembered on the device so an app reopened after the
company paid revives too.

## 4. Counting users, and moving bands

A CRM user is counted by `crm.billable_user_count()`: an `active` `crm.rep_profile` that can sign
in — an identity-provider subject, a CRM login or a linked SSO identity. Disabled (`suspended`) and
departed profiles are not counted, and the CRM's ERP connection is not a rep profile, so it never is.

- **When it is counted.** After an administrator's login change has committed and been answered
  (create a login, enable, set a password, link SSO), and by an hourly `billing_reconcile` job per
  company. Going over a band never delays or refuses the administrator's request.
- **Up, at once.** Over the cap, the item's price moves to the band that fits, with
  `proration_behavior=always_invoice` and an idempotency key per item and target, so the company
  pays the difference now. Each administrator gets **one** `billing_band_changed` notice per band
  reached.
- **Down, at renewal.** Fewer users than the band below's cap move the company down only on the
  last day before the line renews, with `proration_behavior=none`.
- **Over 200** is quoted: the administrators are told and the operator's log says so; the CRM
  never moves it.
- **No Stripe key** — nothing is called; the administrators are told and the pass is reported
  (`move_up_not_configured`) for the operator.
- **Lapsed** — a `past_due` company is not moved up (it owes money first); a **trialing** one over
  10 is told and moves when the trial converts (`over_trial_cap`).

The Stripe client is an injected `StripeApi`: `HttpStripeClient` in production (form-encoded,
`STRIPE_API_BASE_URL` https, or http on loopback for tests), `FakeStripe` in suites.

## 5. The trial

The scheduler's `billing_trial` job (every minute) gives each active company one
`crm.billing_trial_start` row and carries it to `started` or `adopted`:

- a live subscription **already carrying** a CRM line → **adopted**, nothing created;
- a live subscription **without** one → a `crm_pharma` u10 item added to it;
- **no** live subscription → a new customer (or the ERP's) and a 30-day **trialing** subscription
  at u10, no card, `trial_settings.end_behavior.missing_payment_method = cancel` (as the ERP does).

Stripe cannot trial an item on an existing subscription, so the item's first month is free a
different way: on a `trialing` subscription it is added with `proration_behavior=none`; on an
`active` one, monthly or annual, it is added unprorated with a 100% item discount for 30 days and
the rest of the period is invoiced when the month ends (ADR-0011, which replaced this section's
first rule — free only until the renewal, prorated now on an annual subscription).

**Provisioning never waits on Stripe.** A company is provisioned by `INSERT INTO crm.tenant`, as
before. If Stripe is unreachable the step records the failure and retries with backoff (1 minute
doubling to an hour); until it lands the company has full access (`provisioning`). Every Stripe
call carries an idempotency key, and the customer is searched for before one is created, so a retry
never makes a second customer or subscription.

## 6. The administrator's screen

`#/admin/billing` in the field app (EN and AR): the plan and band, the users counted against the
cap (with a meter), the trial's end, the status and when reads stop, the CRM's own step if it is
still being set up, and a link to the **Stripe billing portal** (`POST /v1/admin/billing/portal`,
an administrator-only route; the URL is used once and never stored). `GET /v1/admin/billing` is
administrator-only; `GET /v1/billing/status` is every rep's and says nothing about money.

## 7. Secrets

From the environment only: `CRM_STRIPE_WEBHOOK_SECRET` (the CRM endpoint's own signing secret),
`CRM_STRIPE_API_KEY` (falls back to `STRIPE_API_KEY`; a restricted key with write access to
customers, subscriptions, subscription items and billing portal sessions, read access to prices),
`STRIPE_API_BASE_URL` (tests only), `CRM_BILLING_PORTAL_RETURN_URL`. `deploy/README.md` documents
the endpoint, the events to subscribe it to and every variable; `deploy/docker-compose.yml` passes
them to the API and the scheduler, off by default.

## What was added

- **Tables:** `crm.billing_account`, `crm.billing_trial_start` (both under RLS, both erased with
  the tenant); the function `crm.billable_user_count()`; `billing_band_changed` on the notification
  kinds and `billing_trial` / `billing_reconcile` on the job names, composed onto the shared lists.
- **Routes:** `POST /v1/billing/stripe/webhook` (public, only when on), `GET /v1/billing/status`,
  `GET /v1/admin/billing`, `POST /v1/admin/billing/portal`.
- **Package:** `@crm/billing` (catalog, access rule, config, store, Stripe client and signature,
  webhook ingest, trial starter, band reconciler, notices, service, and `@crm/billing/testing` with
  the fake).
- **Problem types:** `subscription-read-only`, `subscription-blocked`.

## Verified live

`scripts/verify-billing-live.sh` (Stripe stand-in on loopback; ERP unreachable on purpose):

1. Acme's ERP subscription with `erp_core` u25 **and** `crm_pharma` u10 was **adopted** by the
   trial step, which created nothing and wrote `crm_tenant_id` beside the ERP's keys; a signed
   webhook was recorded as **u10, the CRM's line only**; a forged signature was 422 and changed
   nothing.
2. Beta got **one** customer and **one** subscription, `trialing` for 30 days at u10 with no card,
   asked to cancel at trial end without one.
3. Gamma was provisioned while Stripe was unreachable: the company was active at once, the first
   attempt was recorded with its error and nothing reached Stripe; once Stripe answered, the retry
   created one customer and one trialing subscription.
4. Enabling Acme's 11th login moved the CRM item to u25 with one `always_invoice` update, the ERP
   item untouched, and exactly **one** notice to the one administrator; a 12th moved nothing and
   told nobody.
5. `past_due`: reads 200, writes 402 `subscription-read-only`, a late older event not applied; the
   app showed the banner and **held** a visit (pending, no attempt counted, nothing in `crm.visit`).
   Fourteen days on (the lapse moved back in the row) the company was blocked — reads 402
   `subscription-blocked`, the billing screen still reachable — and the visit was still on the
   phone. Paid again, the app noticed on its own poll and sent the held visit, once, under the id
   the phone minted.

Screenshots at 390px, English and Arabic, of the billing screen and the lapsed banner.

## What the ERP should change

These are the ERP's to make (read here, not edited):

- **Its trial starter always creates a new subscription**, and searches for the customer by
  `erp_tenant_id` only, and only on a retry. If the CRM gave a company its trial first, the ERP's
  approval would make a **second** customer and subscription. It should look the customer up by
  `erp_tenant_id` then `crm_tenant_id` first, and **add** its ERP Core item to the live
  subscription it finds, as the CRM does for its own.
- Its webhook attributes a subscription by `tenant_id` only; the CRM sets it, so this works today.
  Reading `erp_tenant_id` / `crm_tenant_id` as fallbacks would make it robust to a subscription
  created by hand in the dashboard.
- Stripe's customer search is eventually consistent (about a minute). Both products' retries cover
  it; neither should treat "not found" right after a create as "absent".

## Open

- ~~**An annual `active` subscription gets no free CRM month.**~~ Settled by ADR-0011: every
  `active` subscription, monthly or annual, gets 30 free days, then the rest of the period.
- **Access with no recorded row is full while the trial step is making the line.** A company whose
  step can never succeed (no Stripe key, a price missing from the catalog) keeps full access; the
  step's error is on the administrator's screen and in the scheduler's log. ~~Nothing escalates
  it.~~ Closed by ADR-0016 §14: after five failed attempts the administrators are told
  (`billing_trial_stuck`), and again roughly daily while it stays stuck.
- **A trialing company over 10 users** is told so but not moved — Stripe bills a trial nothing, so
  there is nothing to prorate. It moves, prorated from then, at the first pass after the trial
  converts (within the hour), so its first invoice is at u10.
- ~~**The scheduler needs the webhook secret too** (the configuration requires it whenever billing is
  on) although it never verifies a signature; it is only checked for presence.~~ Closed by ADR-0016
  §15.
- **The 10-second access cache** means a lapse or a payment reaches the gate up to 10 seconds late
  on an API instance that did not receive the webhook.
- **Quoted (over 200)** is told and logged, not acted on; there is no operator surface for it.
