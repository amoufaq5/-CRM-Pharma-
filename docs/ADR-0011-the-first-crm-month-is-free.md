# ADR-0011: The first CRM month is free, on every subscription that adds it

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-17) |
| **Date** | 2026-12-17 |
| **Amends** | ADR-0010 §5 (the trial) and its first *Open* item |
| **Related** | ADR-0010 (the CRM bills its own module), CrossEngin's subscription model (bands, 30-day trial, annual is ten months) |
| **Migration** | `0121_the_first_crm_month_is_free.sql` |
| **Verified** | contract tests on PostgreSQL 16 against the fake Stripe; `scripts/verify-billing-live.sh` (the real API and scheduler as `crm_app`, the field app in Chromium at 390px, the Stripe stand-in) |

A company new to CrossEngin gets the CRM on a 30-day trial. A company that already pays for the ERP
and adds the CRM did not get the same month: ADR-0010 added the CRM item to its subscription with
`proration_behavior=create_prorations` on an annual subscription, so the rest of the year was
invoiced at once, and with `none` on a monthly one, so the CRM was free only until that
subscription's next renewal — nine days, say, rather than thirty. This records the rule that
replaces both.

**The rule.** A company adding the CRM to an existing paid (`active`) subscription, monthly or
annual, pays nothing for the CRM for its first 30 days. After that the CRM is charged at its band's
price for the rest of the subscription's current period, and renews with the company's other lines.
One rule for both intervals: the monthly gap was the same defect, shorter.

A `trialing` subscription is unchanged: the CRM is added with `proration_behavior=none` and no
discount, because Stripe already bills a trial nothing and the trial converts the whole
subscription together. A company with no subscription still gets the new 30-day trialing
subscription of ADR-0010.

---

## 1. The options, measured

Stripe cannot trial one item on a subscription that is not trialing, so "free for 30 days" has to be
built from a price, a discount, an invoice or a delay. Four candidates were run against the fake
Stripe (`free-month-options.test.ts`), each on the same customer: an ERP subscription with 165 days
left in its year (or 9 left in its month), the CRM added on day 0 at u10, an 11th login on day 10
moving it to u25, and the renewal after that. The figure is the CRM's net amount in cents on every
invoice that carries a CRM line.

**Annual** (u10 $1,990/yr, u25 $3,990/yr):

| Option | Day 0 | Day 10 | Day 30 | Day 165 (renewal) | Reads as |
|---|---|---|---|---|---|
| A — prorate now (ADR-0010) | — | 174,890 | — | 399,000 | no free day at all |
| B — a coupon worth one month, once (16,583) | 73,376 | 84,931 | — | 399,000 | a discount on a charge, not a free month; the move is charged at full proration |
| **C — item discount for 30 days, then charge the rest** | **0** (receipt) | **—** | **147,575** | **399,000** | **"first month free, YYYY-MM-DD to YYYY-MM-DD", then "the rest of the period"** |
| D — add the item on day 30 | — | — | 147,575 | 399,000 | correct money, but no CRM line in Stripe for a month and nothing to show |

**Monthly** (u10 $199, u25 $399; the ERP renews on day 9 and day 40):

| Option | Day 0 | Day 9 | Day 10 | Day 30 | Day 40 |
|---|---|---|---|---|---|
| A — unprorated (ADR-0010) | — | 19,900 | 19,355 | — | 39,900 |
| B — a one-month coupon, once | 0 | 19,900 | 19,355 | — | 39,900 |
| **C** | **0** (receipt) | **0** (199.00, discounted) | **—** | **12,871** | **39,900** |
| D | — | — | — | 12,871 | 39,900 |

B is free for nine days on a monthly subscription and is a partial discount on an annual one; it
cannot be read as a free month in either. A and B both charge the band move during the free time.
D gets the money right only by not having the line: the company's subscription says nothing about
the CRM for a month, the band counter has nothing to move, and nothing can be shown to the
administrator. C is the only one whose invoices say what happened.

## 2. The decision: an item discount, then the CRM charges the rest itself

1. **Adding the line.** The trial step writes a `crm.billing_free_month` row (`promised`) first,
   then adds the item to the existing subscription with `proration_behavior=none` and an
   **item-level discount** from the coupon `crossengin_crm_pharma_first_month_free` (100% off,
   duration `forever`, restricted to the CRM product), metadata
   `crossengin_free_month: item`. The free month's start and end come from Stripe's own `created`
   on the item, so a retried request is byte-identical and the idempotency key holds; the row
   becomes `granted` with `free_until = created + 30 days`.
2. **The receipt.** A $0 invoice is issued at once, carrying one line, "Pharma CRM, up to 10 users —
   first month free, 2026-12-17 to 2027-01-16", so the company's invoice list shows the CRM from
   day one. The CRM's own invoices are created with `pending_invoice_items_behavior=exclude` so they
   never sweep up the subscription's pending items, the line is an invoice item attached with
   `invoice=`, and the invoice is finalized (it is paid at zero).
3. **The end of the month.** When `free_until` passes, the scheduler (the `billing_trial` job, which
   now also runs the free month) removes the discount from the item and invoices the rest of the
   subscription's current period at the item's **current** band and quantity:
   `round(unitAmount × qty × (periodEnd − max(freeUntil, periodStart)) / (periodEnd − periodStart))`,
   the same arithmetic Stripe uses for a proration. The line reads "Pharma CRM, up to 25 users —
   2027-01-16 to 2027-05-31, after the first month free". From the next renewal the CRM renews in
   full with the rest of the subscription.

The CRM computes the charge rather than letting Stripe prorate it because removing a discount is not
a proration event in Stripe — there is no API that says "charge from now what this discount was
covering" — and because the amount has to be the band the company is on *when the month ends*, not
when it began.

**Settlement is exactly-once.** The charge is decided and written (`charged_cents`, from, until)
under a transaction-scoped advisory lock before any Stripe call; the invoice is found again by its
line metadata on a retry, so a crash between creating and finalizing it never makes a second one.
A subscription that has been canceled, expired or lost its item ends the month with no charge
(`ended`); a paused or incomplete one waits, asked again hourly; `past_due` and `unpaid` are still
charged, because the CRM was used. Stripe failures back off from one minute to an hour, as the trial
step does.

## 3. A band move during the free month

Enabling an 11th login inside the free month moves the item to u25 with
`proration_behavior=none` (idempotency key `…-free-month`), under the same lock the settlement
takes, so a move and the end of the month cannot interleave. The discount stays on the item, so the
free time is not charged at either band, and the free month does not end. The administrators are
told so: "Your first CRM month is free until 2027-01-16, so nothing is charged for the move now;
when the free month ends, the rest of the billing period is invoiced at $3,990.00 per year." After
the month, moves are prorated and invoiced at once as ADR-0010 describes.

## 4. What an administrator sees

`GET /v1/admin/billing` carries `freeMonth` (open, status, the end date, and once charged the amount
and period). `#/admin/billing` shows, in English and Arabic: "**First month free, until
2027-01-16.** Nothing is charged for the CRM until then. After it, the rest of your subscription's
year is invoiced at $3,990.00 per year, and the CRM renews with the rest of your subscription." —
and once settled, that the free month has ended and what was invoiced.

## 5. What the ERP's catalog must add

The CRM creates the coupon itself if it is missing and checks an existing one before using it
(`ensureFirstMonthCoupon`: right percentage, duration and product restriction, or the step refuses
with the reason rather than discounting the wrong thing). Creating it from the catalog is still the
right home, so that both products agree on it:

| Field | Value |
|---|---|
| id | `crossengin_crm_pharma_first_month_free` |
| name | `First month of the Pharma CRM free` |
| percent_off | `100` |
| duration | `forever` (the CRM removes it from the item; it is never applied to a customer or a subscription) |
| applies_to.products | `[crossengin_crm_pharma]` |
| metadata | `crossengin_module: crm_pharma` |

`operate-server stripe-catalog`'s coupon creation today supports only id, name, percent off and
`forever`; it would need `applies_to.products` and metadata. **No new prices**: the line is charged
at the existing `crossengin_crm_pharma_<band>_<interval>` price's unit amount.

The CRM's restricted key now also needs **Coupons** (read and write), **Invoices** (write) and
**Invoice items** (write), beside ADR-0010's Customers, Subscriptions, Subscription items, Billing
portal and Prices.

## 6. Verified

- **Contract tests** (PostgreSQL 16, fake Stripe): the annual add ($0 receipt naming the 30 days,
  the discount on the item, no proration); the move inside the month (unprorated, discount kept,
  the notice); the settlement at the current band for the rest of the year, exactly once across a
  retry; the monthly add (renewal inside the month invoiced $0, the rest of that month charged at
  the end); a canceled subscription ending the month uncharged; a coupon of the wrong shape refused;
  recovery from a crash after the item was added; the summary; trialing subscriptions unchanged.
- **Live** (`scripts/verify-billing-live.sh`): Delta, an annual u25 ERP customer 200 days into its
  year — the first CRM invoice $0, the 11th login moving the line to u25 with nothing charged, the
  notice, the screen in both languages; then, with the month's end moved to the present (the run
  cannot wait 30 days), the discount removed and one invoice for the rest of the year at u25,
  $1,803.69 = $3,990.00 × 165 of 365 days, recorded on the row, and the renewal billing a full,
  undiscounted u25 year beside the ERP's line. Epsilon, a monthly customer 21 days in — a free month
  of thirty days rather than the nine left before its renewal, the renewal inside it billing the ERP
  in full and the CRM $0, then $199.00 for the rest of that month, and the month after billed in
  full. Screenshots at 390px, English and Arabic.

## Open

- **A settlement delayed past a renewal** (the scheduler down for longer than the gap between the
  month's end and the renewal) charges the new period in full at settlement but never charges the
  days between the month's end and that renewal; the renewal itself is invoiced at $0 because the
  discount is still on the item. Bounded by the outage and in the customer's favour.
- **Item-level discounts** (`discounts[][coupon]` on a subscription item) are assumed from the
  Stripe API version the deployment pins; the fake models them as Stripe documents them. A
  deployment on an older API version would need `coupon` on the item instead.
- ~~**The ERP's ADRs were renumbered** (0530–0532 became 0524–0526 in CrossEngin); ADR-0010 still
  cites the old numbers.~~ Closed by commit `bb79afb`, recorded by ADR-0016.
