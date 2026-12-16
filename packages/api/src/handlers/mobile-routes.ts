import {
  DEVICE_PLATFORMS,
  INSTALLATION_ID_SHAPE,
  InvalidOfflinePolicyError,
  MAX_REFERENCE_HOURS,
  listDevices,
  offlinePolicy,
  offlinePolicyDelta,
  registerDevice,
  revokeDevice,
  setOfflinePolicy,
  type OfflinePolicyChange,
} from "@crm/device";
import { fourEyesRequired, proposeConfigChange, withAttribution, withTenantContext } from "@crm/db";
import { notifyPendingApprovals } from "@crm/notify";
import type { PoolClient } from "pg";
import { z } from "zod";

import { requireRole, type Principal } from "../principal.js";
import { ApiError, validationFailed } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import type { HandlerDeps } from "./routes.js";

/**
 * The phone app's routes (docs/ADR-0006): registering a device for push, and the offline
 * policy the app enforces.
 *
 * In their own module rather than in `routes.ts`, which is the file every area edits; this one
 * is added to the router by a single call there.
 */

type Ctx = RequestContext<Principal>;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const errors: Record<string, string> = {};
  for (const issue of result.error.issues) errors[issue.path.join(".") || "_"] = issue.message;
  throw validationFailed("the request body is not valid", errors);
}

async function inTenant<T>(deps: HandlerDeps, p: Principal, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const client = await deps.pool.connect();
  try {
    return await withTenantContext(client, p.tenantId, fn);
  } finally {
    client.release();
  }
}

const INSTALLATION = z.string().regex(INSTALLATION_ID_SHAPE, "an installation id is 8 to 64 letters, digits, - or _");

const RegisterBody = z
  .object({
    platform: z.enum(DEVICE_PLATFORMS),
    // FCM tokens carry no whitespace; 4096 is the column's ceiling against garbage.
    token: z.string().min(20).max(4096).regex(/^\S+$/, "a device token has no whitespace"),
    locale: z.enum(["en", "ar"]),
    appVersion: z.string().min(1).max(40).optional(),
  })
  .strict();

const PolicyBody = z
  .object({
    referenceWarnHours: z.number().int().min(1).max(MAX_REFERENCE_HOURS).optional(),
    referenceBlockHours: z.number().int().min(1).max(MAX_REFERENCE_HOURS).optional(),
    reason: z.string().min(10).max(1000),
  })
  .strict();

export function addMobileRoutes(router: Router<Principal>, deps: HandlerDeps): void {
  const now = deps.now ?? ((): Date => new Date());

  /** The caller's own registered phones. Nobody else's: which phones a colleague uses is theirs. */
  router.add({
    method: "GET",
    pattern: "/v1/me/devices",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const data = await inTenant(deps, ctx.principal, (tx) =>
        listDevices(tx, ctx.principal.tenantId, ctx.principal.repProfileId),
      );
      return { status: 200, body: { data } };
    },
  });

  /**
   * Register this installation for push, after sign-in.
   *
   * PUT on the installation id, because the app calls it on every launch with whatever token
   * FCM last gave it: the same call twice is the same registration, and a new token replaces
   * the old one. 201 the first time, 200 after. The rep is ALWAYS the caller — a body naming
   * somebody else is not a field this route has.
   */
  router.add({
    method: "PUT",
    pattern: "/v1/me/devices/:installationId",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const installationId = parse(INSTALLATION, ctx.params["installationId"]);
      const input = parse(RegisterBody, ctx.body);
      try {
        const result = await inTenant(deps, ctx.principal, (tx) =>
          registerDevice(
            tx,
            ctx.principal.tenantId,
            {
              repProfileId: ctx.principal.repProfileId,
              installationId,
              platform: input.platform,
              token: input.token,
              locale: input.locale,
              appVersion: input.appVersion ?? null,
            },
            now(),
          ),
        );
        return {
          status: result.created ? 201 : 200,
          body: { device: result.device, superseded: result.superseded.length },
        };
      } catch (err) {
        // Two first registrations of one token racing each other: the loser meets the partial
        // unique index. A retry finds the winner's row and supersedes it, so say "try again".
        if ((err as { code?: unknown }).code === "23505") {
          throw new ApiError("conflict", "this device was registered by another request at the same moment — retry");
        }
        throw err;
      }
    },
  });

  /**
   * Sign-out: this installation stops receiving this rep's pushes. Idempotent — signing out
   * twice, or signing out a phone that never got a token, is not an error.
   */
  router.add({
    method: "DELETE",
    pattern: "/v1/me/devices/:installationId",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const installationId = parse(INSTALLATION, ctx.params["installationId"]);
      const revoked = await inTenant(deps, ctx.principal, (tx) =>
        revokeDevice(tx, ctx.principal.tenantId, ctx.principal.repProfileId, installationId, "signed_out", now()),
      );
      return { status: 200, body: { revoked } };
    },
  });

  /** The tenant's offline policy, for every signed-in rep: the app enforces it. */
  router.add({
    method: "GET",
    pattern: "/v1/offline-policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const body = await inTenant(deps, ctx.principal, (tx) => offlinePolicy(tx, ctx.principal.tenantId));
      return { status: 200, body };
    },
  });

  /**
   * Set it. `compliance`, like the disposal policy: these are the figures every rep's phone is
   * held to. Moving the warning takes one signature; moving the block takes two (0091), and a
   * request that would move it comes back 202 with the proposal instead of being applied —
   * exactly the disposal policy's route's two answers.
   */
  router.add({
    method: "PUT",
    pattern: "/v1/admin/offline-policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "compliance");
      const input = parse(PolicyBody, ctx.body);
      if (input.referenceWarnHours === undefined && input.referenceBlockHours === undefined) {
        throw validationFailed("nothing to change", { _: "supply referenceWarnHours, referenceBlockHours, or both" });
      }
      const change: OfflinePolicyChange = {
        ...(input.referenceWarnHours !== undefined ? { referenceWarnHours: input.referenceWarnHours } : {}),
        ...(input.referenceBlockHours !== undefined ? { referenceBlockHours: input.referenceBlockHours } : {}),
      };

      const decided = await inTenant(deps, ctx.principal, async (tx) => {
        const current = await offlinePolicy(tx, ctx.principal.tenantId);
        const moving = offlinePolicyDelta(current, change);
        // Checked before a proposal is filed, so two people are never asked to approve a pair
        // of figures the table would refuse.
        const warn = change.referenceWarnHours ?? current.referenceWarnHours;
        const block = change.referenceBlockHours ?? current.referenceBlockHours;
        if (warn >= block) {
          throw validationFailed("the warning must come before the block", {
            referenceWarnHours: `${warn}h is not before the block at ${block}h`,
          });
        }
        return { moving, needed: await fourEyesRequired(tx, "offline_policy", moving) };
      });
      if (Object.keys(decided.moving).length === 0) {
        throw new ApiError("conflict", "the offline policy already has those figures — nothing would change");
      }

      if (decided.needed.length > 0) {
        const proposal = await inTenant(deps, ctx.principal, async (tx) => {
          const result = await proposeConfigChange(tx, ctx.principal.tenantId, {
            tableName: "offline_policy",
            rowKey: { tenant_id: ctx.principal.tenantId },
            // The whole intended pair, so the approver sees both figures and the applier
            // writes both: approving a block of 72h must not silently leave a warning the
            // proposer also asked to move.
            changes: decided.moving,
            proposedBy: ctx.principal.repProfileId,
            reason: input.reason,
          });
          await notifyPendingApprovals(tx, ctx.principal.tenantId, { onlyProposalId: result.proposal.id });
          return result.proposal;
        });
        return { status: 202, body: proposal };
      }

      try {
        const body = await inTenant(deps, ctx.principal, (tx) =>
          withAttribution(tx, { repProfileId: ctx.principal.repProfileId, reason: input.reason }, (t) =>
            setOfflinePolicy(t, ctx.principal.tenantId, change),
          ),
        );
        return { status: 200, body };
      } catch (err) {
        if (err instanceof InvalidOfflinePolicyError) throw validationFailed(err.message);
        throw err;
      }
    },
  });
}

/**
 * Applies an approved offline-policy proposal (0062). Called from `applyProposal` in
 * `routes.ts`, inside the attribution block the approve route opens with the proposal set.
 */
export async function applyOfflinePolicyProposal(
  tx: PoolClient,
  tenantId: string,
  changes: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const warn = changes["reference_warn_hours"];
  const block = changes["reference_block_hours"];
  return setOfflinePolicy(tx, tenantId, {
    ...(typeof warn === "number" ? { referenceWarnHours: warn } : {}),
    ...(typeof block === "number" ? { referenceBlockHours: block } : {}),
  });
}
