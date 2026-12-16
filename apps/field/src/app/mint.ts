import { mintUuidV7 } from "@crm/client";

/**
 * A new id, minted HERE before any network exists. The server upserts by it, so a replay after
 * a dropped connection lands on the same row rather than filing twice.
 */
export function mintId(): string {
  return mintUuidV7({ now: () => Date.now(), randomBytes: (b) => crypto.getRandomValues(b) });
}
