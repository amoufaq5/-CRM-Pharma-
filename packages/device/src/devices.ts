import type { PoolClient } from "pg";

/**
 * A rep's phones (0090), as the app registers them.
 *
 * Every function takes a client already inside the tenant's context (`withTenantContext`), and
 * every one is about ONE rep: the caller's own registrations. There is no function here that
 * reads another rep's devices for a route, because there is no reason anybody should see which
 * phones a colleague uses — the dispatcher reads tokens, and only inside the queue's own claim.
 */

export const DEVICE_PLATFORMS = ["android", "ios"] as const;
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];

export const DEVICE_REVOKE_REASONS = ["signed_out", "token_rotated", "reassigned", "unregistered", "rejected"] as const;
export type DeviceRevokeReason = (typeof DEVICE_REVOKE_REASONS)[number];

export const INSTALLATION_ID_SHAPE = /^[A-Za-z0-9_-]{8,64}$/;

export interface RegisterDeviceInput {
  readonly repProfileId: string;
  readonly installationId: string;
  readonly platform: DevicePlatform;
  readonly token: string;
  readonly locale: "en" | "ar";
  readonly appVersion?: string | null;
}

/** A registration as the rep sees it. The token is never sent back whole. */
export interface DeviceView {
  readonly id: string;
  readonly installationId: string;
  readonly platform: DevicePlatform;
  readonly locale: "en" | "ar";
  readonly appVersion: string | null;
  /** The last six characters, enough to tell two phones apart and useless to anyone else. */
  readonly tokenSuffix: string;
  readonly registeredAt: string;
  readonly lastSeenAt: string;
  readonly lastPushAt: string | null;
}

interface DeviceRow {
  readonly id: string;
  readonly installation_id: string;
  readonly platform: DevicePlatform;
  readonly locale: "en" | "ar";
  readonly app_version: string | null;
  readonly token: string;
  readonly registered_at: Date;
  readonly last_seen_at: Date;
  readonly last_push_at: Date | null;
}

function view(row: DeviceRow): DeviceView {
  return {
    id: row.id,
    installationId: row.installation_id,
    platform: row.platform,
    locale: row.locale,
    appVersion: row.app_version,
    tokenSuffix: row.token.slice(-6),
    registeredAt: row.registered_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
    lastPushAt: row.last_push_at === null ? null : row.last_push_at.toISOString(),
  };
}

export interface RegisterResult {
  readonly device: DeviceView;
  /** True when this was a new registration rather than the same one seen again. */
  readonly created: boolean;
  /** Earlier registrations this one ended, with why — a token the previous rep on the phone held. */
  readonly superseded: readonly { readonly id: string; readonly reason: DeviceRevokeReason }[];
}

/**
 * Registers a device for a rep, idempotently.
 *
 * The same (rep, installation, token) seen again only moves `last_seen_at` and the language: an
 * app re-registers on every launch, and that must not grow the table. Anything else ends the
 * registrations it collides with FIRST, in this transaction, so the partial unique indexes can
 * never be what refuses the insert:
 *
 *   * the same TOKEN held by anybody else's registration — another rep signed in on this phone,
 *     or this rep reinstalled — is `reassigned`: the phone now reaches only the new holder;
 *   * this rep's same INSTALLATION under a different token is `token_rotated`: FCM refreshed it.
 *
 * `FOR UPDATE` on the colliding rows serialises two registrations racing for one token, so the
 * second waits for the first and then supersedes it rather than failing on the index.
 */
export async function registerDevice(
  tx: PoolClient,
  tenantId: string,
  input: RegisterDeviceInput,
  now: Date,
): Promise<RegisterResult> {
  const { rows: same } = await tx.query<DeviceRow>(
    `UPDATE crm.push_device
        SET last_seen_at = $6, locale = $5, app_version = $7, platform = $4
      WHERE tenant_id = $1 AND rep_profile_id = $2 AND installation_id = $3 AND token = $8
        AND revoked_at IS NULL
      RETURNING id, installation_id, platform, locale, app_version, token, registered_at, last_seen_at, last_push_at`,
    [tenantId, input.repProfileId, input.installationId, input.platform, input.locale, now, input.appVersion ?? null, input.token],
  );
  if (same[0] !== undefined) return { device: view(same[0]), created: false, superseded: [] };

  const { rows: colliding } = await tx.query<{ id: string; rep_profile_id: string; installation_id: string; token: string }>(
    `SELECT id, rep_profile_id, installation_id, token
       FROM crm.push_device
      WHERE tenant_id = $1 AND revoked_at IS NULL
        AND (token = $2 OR (rep_profile_id = $3 AND installation_id = $4))
      FOR UPDATE`,
    [tenantId, input.token, input.repProfileId, input.installationId],
  );
  const superseded: { id: string; reason: DeviceRevokeReason }[] = [];
  for (const row of colliding) {
    const reason: DeviceRevokeReason = row.token === input.token ? "reassigned" : "token_rotated";
    await tx.query(
      `UPDATE crm.push_device SET revoked_at = $3, revoked_reason = $4
        WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL`,
      [tenantId, row.id, now, reason],
    );
    // A push still queued for a registration that has just ended would go to the new holder of
    // the token. It is the old holder's signal, so it is skipped rather than sent.
    await skipQueued(tx, tenantId, row.id, now, `the registration ended (${reason}) before this was sent`);
    superseded.push({ id: row.id, reason });
  }

  const { rows } = await tx.query<DeviceRow>(
    `INSERT INTO crm.push_device
       (tenant_id, rep_profile_id, installation_id, platform, token, locale, app_version, registered_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
     RETURNING id, installation_id, platform, locale, app_version, token, registered_at, last_seen_at, last_push_at`,
    [tenantId, input.repProfileId, input.installationId, input.platform, input.token, input.locale, input.appVersion ?? null, now],
  );
  return { device: view(rows[0]!), created: true, superseded };
}

async function skipQueued(tx: PoolClient, tenantId: string, deviceId: string, now: Date, reason: string): Promise<number> {
  const { rowCount } = await tx.query(
    `UPDATE crm.push_delivery
        SET state = 'skipped', settled_at = $3, last_error = $4
      WHERE tenant_id = $1 AND device_id = $2 AND state IN ('pending', 'in_flight')`,
    [tenantId, deviceId, now, reason],
  );
  return rowCount ?? 0;
}

/**
 * Ends this rep's registration on one installation — signing out.
 *
 * Returns how many rows it ended: zero is not an error, because an app signing out twice, or
 * signing out a device that never got a token, must not be told it failed.
 */
export async function revokeDevice(
  tx: PoolClient,
  tenantId: string,
  repProfileId: string,
  installationId: string,
  reason: DeviceRevokeReason,
  now: Date,
): Promise<number> {
  const { rows } = await tx.query<{ id: string }>(
    `UPDATE crm.push_device SET revoked_at = $4, revoked_reason = $5
      WHERE tenant_id = $1 AND rep_profile_id = $2 AND installation_id = $3 AND revoked_at IS NULL
      RETURNING id`,
    [tenantId, repProfileId, installationId, now, reason],
  );
  for (const row of rows) await skipQueued(tx, tenantId, row.id, now, `the device was revoked (${reason})`);
  return rows.length;
}

/** Ends a registration by its id, because FCM said the token is dead. Used by the dispatcher. */
export async function revokeDeviceById(
  tx: PoolClient,
  tenantId: string,
  deviceId: string,
  reason: DeviceRevokeReason,
  now: Date,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE crm.push_device SET revoked_at = $3, revoked_reason = $4
      WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL`,
    [tenantId, deviceId, now, reason],
  );
  if ((rowCount ?? 0) > 0) await skipQueued(tx, tenantId, deviceId, now, `the device was revoked (${reason})`);
  return (rowCount ?? 0) > 0;
}

/** This rep's live registrations, newest first. */
export async function listDevices(tx: PoolClient, tenantId: string, repProfileId: string): Promise<readonly DeviceView[]> {
  const { rows } = await tx.query<DeviceRow>(
    `SELECT id, installation_id, platform, locale, app_version, token, registered_at, last_seen_at, last_push_at
       FROM crm.push_device
      WHERE tenant_id = $1 AND rep_profile_id = $2 AND revoked_at IS NULL
      ORDER BY registered_at DESC, id`,
    [tenantId, repProfileId],
  );
  return rows.map(view);
}
