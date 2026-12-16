import { Uuid } from "@crm/client";
import { z } from "zod";

/**
 * What the notification-administration screens read (0021 onwards). Beside the area, like the
 * other administrative shapes: nothing here is queued and every read is made with a network.
 * `.passthrough()` so a newer server's extra field does not make this app refuse the answer.
 */

export const ENDPOINT_CHANNELS = ["webhook", "email", "email_recipient"] as const;
export const SEVERITIES = ["info", "warning", "urgent"] as const;

export const Endpoint = z
  .object({
    id: Uuid,
    channel: z.string(),
    url: z.string(),
    secret_env: z.string(),
    min_severity: z.string(),
    kinds: z.array(z.string()).nullable(),
    enabled: z.boolean(),
    description: z.string().nullable(),
    created_by_name: z.string().nullish(),
    created_reason: z.string().nullish(),
    created_at: z.string(),
  })
  .passthrough();
export type Endpoint = z.infer<typeof Endpoint>;
export const EndpointList = z.object({ data: z.array(Endpoint) });
export type EndpointList = z.infer<typeof EndpointList>;

export const EndpointChange = z
  .object({
    id: Uuid,
    changed_at: z.string(),
    changed_by_name: z.string(),
    reason: z.string(),
    min_severity_from: z.string(),
    min_severity_to: z.string(),
    kinds_from: z.array(z.string()).nullable(),
    kinds_to: z.array(z.string()).nullable(),
    enabled_from: z.boolean(),
    enabled_to: z.boolean(),
    description_from: z.string().nullable(),
    description_to: z.string().nullable(),
  })
  .passthrough();
export type EndpointChange = z.infer<typeof EndpointChange>;
export const EndpointChangeList = z.object({ data: z.array(EndpointChange) });
export type EndpointChangeList = z.infer<typeof EndpointChangeList>;

export const Probe = z
  .object({
    id: Uuid,
    channel: z.string(),
    endpoint_url: z.string(),
    endpoint_present: z.boolean(),
    requested_at: z.string(),
    state: z.string(),
    attempts: z.number().int(),
    verdict: z.string().nullable(),
    detail: z.string().nullable(),
    status: z.number().int().nullable(),
    completed_at: z.string().nullable(),
  })
  .passthrough();
export type Probe = z.infer<typeof Probe>;
export const ProbeList = z.object({ data: z.array(Probe) });
export type ProbeList = z.infer<typeof ProbeList>;

export const Retention = z.object({ retain_read_days: z.number().int(), retain_unread_days: z.number().int() }).passthrough();
export type Retention = z.infer<typeof Retention>;

export const ProbeLimits = z.object({
  cooldownSeconds: z.number().int(),
  budget: z
    .object({ used: z.number().int(), maxProbes: z.number().int(), windowSeconds: z.number().int(), nextSlotAt: z.string().nullable() })
    .passthrough(),
});
export type ProbeLimits = z.infer<typeof ProbeLimits>;

export const EndpointCap = z.object({ used: z.number().int(), maxEndpoints: z.number().int() }).passthrough();
export type EndpointCap = z.infer<typeof EndpointCap>;

export const DeliveryRetention = z.object({ retain_delivery_days: z.number().int() }).passthrough();
export type DeliveryRetention = z.infer<typeof DeliveryRetention>;

export const PruneGuard = z
  .object({
    prune_max_share_percent: z.number().int(),
    prune_guard_floor_rows: z.number().int(),
    prune_guard_override_by: z.string().nullable(),
    prune_guard_override_granted_at: z.string().nullable(),
    prune_guard_override_until: z.string().nullable(),
  })
  .passthrough();
export type PruneGuard = z.infer<typeof PruneGuard>;

export const PruneCandidate = z
  .object({
    id: Uuid,
    kind: z.string(),
    severity: z.string(),
    created_at: z.string(),
    was_read: z.boolean(),
    subject_open: z.boolean(),
    subject_unknown: z.boolean(),
    delivery_unsettled: z.boolean(),
  })
  .passthrough();
export type PruneCandidate = z.infer<typeof PruneCandidate>;

export const PrunePreview = z
  .object({
    data: z.array(PruneCandidate),
    guard: PruneGuard,
    wouldRefuse: z.boolean(),
    refusalReason: z.string().nullable(),
    overrideLive: z.boolean(),
    floorWaived: z.boolean(),
    floorWaivedReason: z.string().nullable(),
    prunableTotal: z.number(),
    inboxTotal: z.number(),
    sharePercent: z.number(),
    delivery: z
      .object({
        wouldRefuse: z.boolean(),
        refusalReason: z.string().nullable(),
        prunableTotal: z.number(),
        keptUnsettled: z.number(),
        deliveryTotal: z.number(),
        sharePercent: z.number(),
      })
      .passthrough(),
  })
  .passthrough();
export type PrunePreview = z.infer<typeof PrunePreview>;

export const Delivery = z
  .object({
    id: Uuid,
    notification_id: Uuid,
    endpoint_id: Uuid,
    endpoint_channel: z.string(),
    endpoint_url: z.string(),
    to_address: z.string().nullable(),
    notification_kind: z.string(),
    notification_severity: z.string(),
    recipient_display_name: z.string().nullable(),
    state: z.string(),
    attempts: z.number().int(),
    last_status: z.number().int().nullable(),
    last_error: z.string().nullable(),
    abandoned_reason: z.string().nullish(),
    delivered_at: z.string().nullable(),
    created_at: z.string(),
    notification_present: z.boolean(),
    endpoint_present: z.boolean(),
  })
  .passthrough();
export type Delivery = z.infer<typeof Delivery>;
export const DeliveryList = z.object({ data: z.array(Delivery) });
export type DeliveryList = z.infer<typeof DeliveryList>;
