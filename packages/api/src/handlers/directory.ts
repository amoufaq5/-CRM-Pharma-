import { withTenantContext } from "@crm/db";
import { repDirectory } from "@crm/role";

import { requireRole, type Principal } from "../principal.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import type { HandlerDeps } from "./routes.js";

/**
 * `GET /v1/admin/reps` — the tenant's people, for an administrator.
 *
 * Kept in its own module rather than appended to `routes.ts`, which several increments edit at
 * once: a new read with no write behind it has nothing to share with that file but the
 * tenant-context wrapper, and that is two lines.
 *
 * WHAT IT IS FOR, which is also why it exists at all: the administration screens grant roles and
 * stop emailing a rep, and neither had a list to start from. See `repDirectory` in `@crm/role`.
 *
 * ADMINISTRATOR, unlike `GET /v1/admin/roles`, which any rep may read. The grant log is a
 * statement about how the tenant is governed; this list carries every rep's mailbox, which is a
 * fact about a person and is set by an administrator (0065), so it is read by one.
 *
 * `?includeInactive=true` widens it past active reps — "why is nothing reaching Omar" has a
 * different answer when Omar is suspended, which is `GET /v1/admin/notify-addresses`' own reason
 * for the same parameter.
 */
export function registerDirectoryRoutes(router: Router<Principal>, deps: HandlerDeps): void {
  router.add({
    method: "GET",
    pattern: "/v1/admin/reps",
    handler: async (ctx: RequestContext<Principal>): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const includeInactive = ctx.query.get("includeInactive") === "true";
      const client = await deps.pool.connect();
      try {
        const data = await withTenantContext(client, ctx.principal.tenantId, (tx) =>
          repDirectory(tx, ctx.principal.tenantId, { includeInactive }),
        );
        return { status: 200, body: { data } };
      } finally {
        client.release();
      }
    },
  });
}
