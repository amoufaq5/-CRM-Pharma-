import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { browserStorage, OfflinePolicy, readStoredPolicy, writeStoredPolicy } from "../../offline/policy.js";
import { render } from "../../shell/render.js";
import { device } from "./state.js";

/**
 * The tenant's offline policy, as this device holds it.
 *
 * `currentPolicy()` answers from the device's copy for the signed-in tenant, so it works with no
 * network; `loadPolicy()` asks the server and keeps the answer. A failed read keeps the last
 * answer rather than reverting to the defaults: a device that had been told seven days must not
 * quietly start believing a different figure because one request failed.
 */
export function currentPolicy(): OfflinePolicy {
  const tenant = state.session?.tenantId ?? null;
  if (device.policyTenant !== tenant) {
    device.policy = readStoredPolicy(browserStorage(), tenant);
    device.policyTenant = tenant;
  }
  return device.policy;
}

export async function loadPolicy(): Promise<void> {
  const transport = runtime.transport;
  const tenant = state.session?.tenantId ?? null;
  if (transport === null || tenant === null || !state.online) return;
  const result = await transport.get("/v1/offline-policy");
  if (result.kind !== "ok") return;
  const parsed = OfflinePolicy.safeParse(result.body);
  if (!parsed.success) return;
  device.policy = parsed.data;
  device.policyTenant = tenant;
  writeStoredPolicy(browserStorage(), tenant, parsed.data);
  render();
}
