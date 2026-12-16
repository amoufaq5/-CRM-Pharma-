import type { OfflinePolicy } from "../../offline/policy.js";
import { DEFAULT_OFFLINE_POLICY } from "../../offline/policy.js";
import type { PushStatus } from "../../native/push.js";

/** A phone registered to receive this rep's pushes, as `GET /v1/me/devices` describes it. */
export interface DeviceRow {
  readonly id: string;
  readonly installationId: string;
  readonly platform: "android" | "ios";
  readonly locale: "en" | "ar";
  readonly appVersion: string | null;
  readonly tokenSuffix: string;
  readonly registeredAt: string;
  readonly lastSeenAt: string;
  readonly lastPushAt: string | null;
}

export interface InboxItem {
  readonly id: string;
  readonly subject: string;
  readonly body: string;
  readonly created_at: string;
  readonly read_at: string | null;
}

/**
 * This area's own state (the contributor guide: an area does not grow `app/state.ts`).
 *
 * `policy` is the tenant's offline policy as this device last heard it — the defaults until the
 * first answer, read from the device's copy at boot so it holds with no network.
 */
export const device: {
  policy: OfflinePolicy;
  /** The tenant the policy above was read for, so a second rep's tenant never inherits it. */
  policyTenant: string | null;
  push: PushStatus;
  /** The session the push registration was last attempted for. */
  pushAttemptedFor: string | null;
  installation: string | null;
  devices: readonly DeviceRow[] | null;
  devicesError: string | null;
  devicesOffline: boolean;
  refreshing: boolean;
  savingPolicy: boolean;
  opened: { readonly id: string; readonly item: InboxItem | null; readonly error: string | null; readonly offline: boolean } | null;
} = {
  policy: DEFAULT_OFFLINE_POLICY,
  policyTenant: null,
  push: { kind: "web" },
  pushAttemptedFor: null,
  installation: null,
  devices: null,
  devicesError: null,
  devicesOffline: false,
  refreshing: false,
  savingPolicy: false,
  opened: null,
};
