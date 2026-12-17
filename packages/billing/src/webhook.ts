import { withTenantContext } from "@crm/db";
import type { Pool } from "pg";

import { attributeTenant, snapshotOf } from "./access.js";
import { recordSnapshot, type RecordOutcome } from "./store.js";
import { mapSubscription, verifyStripeSignature, type StripeSignatureVerdict } from "./stripe.js";

/**
 * The CRM's own Stripe webhook endpoint (docs/ADR-0010). Stripe delivers the same subscription
 * events to the ERP's endpoint and to this one, each signed with its endpoint's own secret; the CRM
 * reads only the `crm_pharma` line of the company's subscription and stores it.
 */

/** The events that carry a subscription. Every other event is acknowledged and ignored. */
export const SUBSCRIPTION_EVENT_TYPES = [
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "customer.subscription.trial_will_end",
] as const;

export type WebhookResult =
  | { readonly ok: false; readonly reason: Exclude<StripeSignatureVerdict, { valid: true }>["reason"] }
  | { readonly ok: true; readonly applied: false; readonly why: "not_a_subscription_event" | "no_company" | "company_ids_disagree" | "not_a_crm_company" }
  | {
      readonly ok: true;
      readonly applied: true;
      readonly tenantId: string;
      readonly eventId: string | null;
      readonly status: string;
      readonly hasCrmLine: boolean;
      readonly record: RecordOutcome;
    };

export interface IngestInput {
  readonly pool: Pool;
  readonly payload: string;
  readonly signatureHeader: string;
  readonly secret: string;
  readonly now?: Date;
}

/**
 * Verifies, attributes and records. A verified event the CRM does not act on is `applied: false`
 * and answered 200 — Stripe retries a non-2xx for three days, and there is nothing a retry could
 * change about an event for a company this CRM does not serve.
 */
export async function ingestStripeWebhook(input: IngestInput): Promise<WebhookResult> {
  const now = input.now ?? new Date();
  const verdict = verifyStripeSignature(input.payload, input.signatureHeader, input.secret, now);
  if (!verdict.valid) return { ok: false, reason: verdict.reason };

  const event = verdict.event;
  const type = typeof event["type"] === "string" ? event["type"] : "";
  if (!(SUBSCRIPTION_EVENT_TYPES as readonly string[]).includes(type)) return { ok: true, applied: false, why: "not_a_subscription_event" };
  const data = event["data"];
  const object = data !== null && typeof data === "object" ? (data as Record<string, unknown>)["object"] : undefined;
  const sub = mapSubscription(object);

  const who = attributeTenant(sub.metadata);
  if (who.kind === "none") return { ok: true, applied: false, why: "no_company" };
  if (who.kind === "conflict") return { ok: true, applied: false, why: "company_ids_disagree" };

  // The event's own `created` orders it, so a late older event does not overwrite a newer one.
  const created = typeof event["created"] === "number" && Number.isFinite(event["created"]) ? new Date(event["created"] * 1000) : now;

  const client = await input.pool.connect();
  try {
    // The registry is readable without a tenant context (0009). A company the ERP bills that this
    // CRM does not serve is not an error: the same subscription events reach both endpoints.
    const known = await client.query("SELECT 1 FROM crm.tenant WHERE tenant_id = $1", [who.tenantId]);
    if ((known.rowCount ?? 0) === 0) return { ok: true, applied: false, why: "not_a_crm_company" };
    const snapshot = snapshotOf(who.tenantId, sub, created);
    const record = await withTenantContext(client, who.tenantId, (tx) => recordSnapshot(tx, snapshot));
    return {
      ok: true,
      applied: true,
      tenantId: who.tenantId,
      eventId: typeof event["id"] === "string" ? event["id"] : null,
      status: snapshot.status,
      hasCrmLine: snapshot.crmLine !== null,
      record,
    };
  } finally {
    client.release();
  }
}
