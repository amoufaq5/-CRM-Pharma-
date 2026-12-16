import { idle, readInto, type Remote } from "../../app/remote.js";
import { render } from "../../shell/render.js";
import { Directory } from "../admin/wire.js";
import {
  DeliveryList,
  DeliveryRetention,
  EndpointCap,
  EndpointChangeList,
  EndpointList,
  ProbeLimits,
  PruneGuard,
  PrunePreview,
  Probe,
  ProbeList,
  Retention,
} from "./wire.js";

/** The notification-administration area's own state: one `Remote` per read. */
export const notifyAdmin: {
  endpoints: Remote<EndpointList>;
  cap: Remote<EndpointCap>;
  history: Map<string, Remote<EndpointChangeList>>;
  latestTest: Map<string, Remote<Probe>>;
  tests: Map<string, Remote<ProbeList>>;
  retention: Remote<Retention>;
  probeLimits: Remote<ProbeLimits>;
  deliveryRetention: Remote<DeliveryRetention>;
  guard: Remote<PruneGuard>;
  deliveries: Remote<DeliveryList>;
  oneNotification: Map<string, Remote<DeliveryList>>;
  prune: Remote<PrunePreview>;
  addresses: Remote<Directory>;
  addressesIncludeInactive: boolean;
} = {
  endpoints: idle(),
  cap: idle(),
  history: new Map(),
  latestTest: new Map(),
  tests: new Map(),
  retention: idle(),
  probeLimits: idle(),
  deliveryRetention: idle(),
  guard: idle(),
  deliveries: idle(),
  oneNotification: new Map(),
  prune: idle(),
  addresses: idle(),
  addressesIncludeInactive: false,
};

export async function loadEndpoints(): Promise<void> {
  await Promise.all([
    readInto("/v1/admin/notification-endpoints", EndpointList, notifyAdmin.endpoints, (n) => (notifyAdmin.endpoints = n)),
    readInto("/v1/admin/notifications/endpoint-cap", EndpointCap, notifyAdmin.cap, (n) => (notifyAdmin.cap = n)),
  ]);
  render();
}

export async function loadEndpointDetail(id: string): Promise<void> {
  const enc = encodeURIComponent(id);
  await Promise.all([
    readInto("/v1/admin/notification-endpoints", EndpointList, notifyAdmin.endpoints, (n) => (notifyAdmin.endpoints = n)),
    readInto(`/v1/admin/notification-endpoints/${enc}/history`, EndpointChangeList, notifyAdmin.history.get(id) ?? idle(), (n) =>
      notifyAdmin.history.set(id, n),
    ),
    // 404 here means "never tested", which the screen says in those words.
    readInto(`/v1/admin/notification-endpoints/${enc}/test`, Probe, notifyAdmin.latestTest.get(id) ?? idle(), (n) =>
      notifyAdmin.latestTest.set(id, n),
    ),
    readInto(`/v1/admin/notification-endpoints/${enc}/tests`, ProbeList, notifyAdmin.tests.get(id) ?? idle(), (n) =>
      notifyAdmin.tests.set(id, n),
    ),
  ]);
  render();
}

export async function loadLimits(): Promise<void> {
  await Promise.all([
    readInto("/v1/admin/notifications/retention", Retention, notifyAdmin.retention, (n) => (notifyAdmin.retention = n)),
    readInto("/v1/admin/notifications/probe-limits", ProbeLimits, notifyAdmin.probeLimits, (n) => (notifyAdmin.probeLimits = n)),
    readInto("/v1/admin/notifications/endpoint-cap", EndpointCap, notifyAdmin.cap, (n) => (notifyAdmin.cap = n)),
    readInto(
      "/v1/admin/notifications/delivery-retention",
      DeliveryRetention,
      notifyAdmin.deliveryRetention,
      (n) => (notifyAdmin.deliveryRetention = n),
    ),
    readInto("/v1/admin/notifications/prune-guard", PruneGuard, notifyAdmin.guard, (n) => (notifyAdmin.guard = n)),
  ]);
  render();
}

export async function loadDeliveries(): Promise<void> {
  await readInto("/v1/admin/notification-deliveries?limit=50", DeliveryList, notifyAdmin.deliveries, (n) => (notifyAdmin.deliveries = n));
  render();
}

export async function loadOneNotification(id: string): Promise<void> {
  await readInto(
    `/v1/admin/notifications/${encodeURIComponent(id)}/deliveries`,
    DeliveryList,
    notifyAdmin.oneNotification.get(id) ?? idle(),
    (n) => notifyAdmin.oneNotification.set(id, n),
  );
  render();
}

export async function loadPrune(): Promise<void> {
  await readInto("/v1/admin/notifications/prune-candidates?limit=100", PrunePreview, notifyAdmin.prune, (n) => (notifyAdmin.prune = n));
  render();
}

/** Every rep with the address their notifications are emailed to (`GET /v1/admin/reps`). */
export async function loadAddresses(): Promise<void> {
  const path = notifyAdmin.addressesIncludeInactive ? "/v1/admin/reps?includeInactive=true" : "/v1/admin/reps";
  await readInto(path, Directory, notifyAdmin.addresses, (n) => (notifyAdmin.addresses = n));
  render();
}

/** Test seam. */
export function resetNotifyAdminForTest(): void {
  notifyAdmin.endpoints = idle();
  notifyAdmin.cap = idle();
  notifyAdmin.history.clear();
  notifyAdmin.latestTest.clear();
  notifyAdmin.tests.clear();
  notifyAdmin.retention = idle();
  notifyAdmin.probeLimits = idle();
  notifyAdmin.deliveryRetention = idle();
  notifyAdmin.guard = idle();
  notifyAdmin.deliveries = idle();
  notifyAdmin.oneNotification.clear();
  notifyAdmin.prune = idle();
  notifyAdmin.addresses = idle();
  notifyAdmin.addressesIncludeInactive = false;
}
