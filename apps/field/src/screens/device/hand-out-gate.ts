import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { decideHandOut } from "./freshness.js";
import { currentPolicy } from "./policy-sync.js";

/**
 * The gate a sample hand-out passes before it is queued (ADR-0006), for the samples area to call.
 *
 * Returns null when the hand-out may be queued, or the sentence saying why not. The confirmed
 * holdings are read from the device's cache — the server's last answer — rather than from the
 * screen, whose figures this device has already adjusted itself.
 */
export async function handOutRefusal(lotId: string, quantity: string, now: number = Date.now()): Promise<string | null> {
  const cached = runtime.store === null ? null : await runtime.store.readCache();
  const decision = decideHandOut({
    cachedAt: state.cachedAt,
    now,
    policy: currentPolicy(),
    confirmed: cached?.holdings ?? [],
    onScreen: state.holdings,
    outbox: state.outbox,
    lotId,
    quantity,
  });
  return decision.ok ? null : decision.message;
}
