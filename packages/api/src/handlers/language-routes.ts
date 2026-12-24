import { z } from "zod";

import { companyLanguage, languageStanding, setCompanyLanguage, setRepLanguage } from "@crm/notify";

import { requireRole, type Principal } from "../principal.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import type { RouteHelpers } from "./taxonomy-routes.js";

/**
 * The language notices are written in (0270, docs/ADR-0027).
 *
 * `/v1/me/language` is the signed-in person's own choice: anybody may read and set their own, and
 * the id comes from the token rather than the path, so there is nobody else to name. The app sends
 * it when the person switches language. `/v1/admin/company-language` is the company's default for
 * people who never chose, an administrator's setting recorded with a reason like the others.
 */

type Ctx = RequestContext<Principal>;

const LOCALE = z.enum(["en", "ar"]);
const REASON = z.string().trim().min(10).max(1000);

export function registerLanguageRoutes(router: Router<Principal>, h: RouteHelpers): void {
  router.add({
    method: "GET",
    pattern: "/v1/me/language",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const p = ctx.principal;
      const body = await h.inTenant(p, (tx) => languageStanding(tx, p.tenantId, p.repProfileId));
      return { status: 200, body };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/me/language",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const p = ctx.principal;
      // `null` forgets the choice, so the company's default applies again.
      const input = h.parse(z.object({ locale: LOCALE.nullable() }).strict(), ctx.body);
      const body = await h.inTenant(p, (tx) => setRepLanguage(tx, p.tenantId, p.repProfileId, input.locale));
      return { status: 200, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/company-language",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const p = ctx.principal;
      const body = await h.inTenant(p, (tx) => companyLanguage(tx, p.tenantId));
      return { status: 200, body };
    },
  });

  /** One signature: it changes the language of notices raised from now on for people who never chose, and no notice already raised. */
  router.add({
    method: "PUT",
    pattern: "/v1/admin/company-language",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireRole(ctx.principal, "administrator");
      const p = ctx.principal;
      const input = h.parse(z.object({ defaultLocale: LOCALE, reason: REASON }).strict(), ctx.body);
      const body = await h.asChange(p, input.reason, (tx) => setCompanyLanguage(tx, p.tenantId, input.defaultLocale));
      return { status: 200, body };
    },
  });
}
