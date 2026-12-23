import { state } from "./state.js";

/**
 * Ids as the words a rep recognises, where the device knows them.
 *
 * Shared because three areas need them (the outbox describes a queued row, samples names the
 * lot and the colleague, and the sync report names both). Each falls back to a short id rather
 * than to nothing: "to 3f2b91c4" is a worse sentence than a name and a much better one than
 * "to undefined".
 */

/** A lot id as a lot number, where the device still has the holding that names it. */
export function nameOfLot(lotId: string): string {
  return state.holdings.find((h) => h.lot_id === lotId)?.lot_number ?? lotId.slice(0, 8);
}

/**
 * A warehouse id as the code a rep would recognise, where the device knows one.
 *
 * Falls back to the id for the same reason `nameOfPeer` does: a queued return addressed to
 * a depot that has since left the list still has to be describable, and the id is what the
 * ERP will be told either way.
 */
export function nameOfWarehouse(erpWarehouseId: string): string {
  return state.warehouses.find((w) => w.erp_warehouse_id === erpWarehouseId)?.code ?? erpWarehouseId;
}

/** An ERP account as its name, where the device's account list still has it (docs/ADR-0020). */
export function nameOfAccount(erpAccountId: string): string {
  return state.accounts.find((a) => a.erp_account_id === erpAccountId)?.name ?? erpAccountId;
}

/**
 * A rep id as a name, where the device knows one.
 *
 * Falls back to a short id rather than to nothing: a queued transfer whose recipient has
 * since left the peer list still has to be describable, and "to 3f2b91c4" is a worse
 * sentence than a name but a much better one than "to undefined".
 */
export function nameOfPeer(repProfileId: string): string {
  const peer = state.peers.find((p) => p.rep_profile_id === repProfileId);
  if (peer !== undefined) return peer.display_name;
  const incoming = state.incoming.find((t) => t.sent_by === repProfileId);
  if (incoming !== undefined) return incoming.sent_by_name;
  const sent = state.recallable.find((t) => t.sent_to === repProfileId);
  return sent?.sent_to_name ?? repProfileId.slice(0, 8);
}

/**
 * Who is signed in, for a row that has to name its author.
 *
 * Null is a refusal rather than a default: every write route attributes the record to the
 * caller, so a row queued without an author either gets sent under whoever signs in next —
 * misattributing it — or is held forever. Both are worse than declining to record it.
 */
export function authorId(): string | null {
  return state.me?.repProfileId ?? null;
}

/** A device-minted UUIDv7 — every write is keyed before any network exists. */
export { mintId } from "./mint.js";
