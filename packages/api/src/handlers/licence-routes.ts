import { z } from "zod";

import {
  amendLicence,
  expiringLicences,
  getLicence,
  importLicences,
  LICENCE_CSV_COLUMNS,
  licenceEvents,
  licencePolicy,
  licenceStanding,
  listLicences,
  recordLicence,
  revokeLicence,
  setLicencePolicy,
} from "@crm/sample";

import { requireAnyRole, type Principal } from "../principal.js";
import { notFound } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import type { RouteHelpers } from "./taxonomy-routes.js";

/**
 * The prescriber licence register (0181, docs/ADR-0018).
 *
 * Compliance officers and administrators keep the register; every rep may read a prescriber's
 * standing, because the field app asks before a hand-over rather than after a refusal. The
 * refusal itself is the database's, on the disbursement, whichever path wrote it.
 */

type Ctx = RequestContext<Principal>;

const UUID = z.string().uuid();
const ERP_ID = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "not a valid ERP record id");
const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
const REASON = z.string().trim().min(10).max(1000);
const TEXT = (max: number) => z.string().trim().min(1).max(max);

const KEEPERS = ["compliance", "administrator"] as const;

const LicenceBody = z
  .object({
    erpContactId: ERP_ID,
    hcpName: TEXT(200),
    licenceNumber: TEXT(64),
    issuingAuthority: TEXT(120),
    country: z.string().regex(/^[A-Za-z]{2}$/, "a two-letter ISO 3166 country code"),
    region: TEXT(60).nullable().optional(),
    specialty: TEXT(120).nullable().optional(),
    validFrom: ISO_DATE,
    validTo: ISO_DATE.nullable().optional(),
    documentReference: TEXT(300).nullable().optional(),
    reason: REASON,
  })
  .strict();

const AmendBody = z
  .object({
    hcpName: TEXT(200).optional(),
    country: z.string().regex(/^[A-Za-z]{2}$/).optional(),
    region: TEXT(60).nullable().optional(),
    specialty: TEXT(120).nullable().optional(),
    validFrom: ISO_DATE.optional(),
    validTo: ISO_DATE.nullable().optional(),
    documentReference: TEXT(300).nullable().optional(),
    reason: REASON,
  })
  .strict();

const RevokeBody = z.object({ reason: REASON }).strict();
const ImportBody = z
  .object({ csv: z.string().min(1).max(2_000_000), reason: REASON, dryRun: z.boolean().optional() })
  .strict();
const PolicyBody = z
  .object({
    requiredFor: z.enum(["none", "controlled", "drug_samples"]),
    warnDays: z.number().int().min(1).max(365),
    reason: REASON,
  })
  .strict();

const today = (): string => new Date().toISOString().slice(0, 10);

export function registerLicenceRoutes(router: Router<Principal>, h: RouteHelpers): void {
  /**
   * A prescriber's licences and their standing on a day (today by default), for any rep.
   * `required` says whether the company's policy will ask for one at all, so the app can say
   * "not needed here" rather than show an empty register as a warning.
   */
  router.add({
    method: "GET",
    pattern: "/v1/hcp-licences",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      const contact = h.parse(ERP_ID, ctx.query.get("contact"));
      const on = ctx.query.get("on") === null ? today() : h.parse(ISO_DATE, ctx.query.get("on"));
      const body = await h.inTenant(ctx.principal, async (tx) => ({
        policy: await licencePolicy(tx),
        standing: await licenceStanding(tx, contact, on),
        on,
        data: await listLicences(tx, { erpContactId: contact, includeRevoked: true }),
      }));
      return { status: 200, body };
    },
  });

  // ---- the register: compliance and administrators -------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/admin/hcp-licences",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const search = ctx.query.get("q");
      const includeRevoked = ctx.query.get("revoked") === "true";
      const data = await h.inTenant(ctx.principal, (tx) =>
        listLicences(tx, { search: search === null || search.trim() === "" ? undefined : search.trim(), includeRevoked }),
      );
      return { status: 200, body: { data, columns: LICENCE_CSV_COLUMNS } };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/hcp-licences/expiring",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const policy = await licencePolicy(tx);
        const raw = ctx.query.get("days");
        const days = raw === null ? policy.warn_days : h.parse(z.coerce.number().int().min(1).max(365), raw);
        return { days, data: await expiringLicences(tx, today(), days) };
      });
      return { status: 200, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/hcp-licences/policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const body = await h.inTenant(ctx.principal, (tx) => licencePolicy(tx));
      return { status: 200, body };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/admin/hcp-licences/policy",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const input = h.parse(PolicyBody, ctx.body);
      const body = await h.asChange(ctx.principal, input.reason, (tx) =>
        setLicencePolicy(tx, ctx.principal.tenantId, { required_for: input.requiredFor, warn_days: input.warnDays }),
      );
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/hcp-licences",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const { reason, ...input } = h.parse(LicenceBody, ctx.body);
      const p = ctx.principal;
      const body = await h.inTenant(p, (tx) => recordLicence(tx, p.tenantId, input, p.repProfileId, reason));
      return { status: 201, body };
    },
  });

  /** All or nothing: a file with a problem on any line imports nothing, and every problem is named. */
  router.add({
    method: "POST",
    pattern: "/v1/admin/hcp-licences/import",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const input = h.parse(ImportBody, ctx.body);
      const p = ctx.principal;
      const body = await h.inTenant(p, (tx) =>
        importLicences(tx, p.tenantId, input.csv, p.repProfileId, input.reason, { dryRun: input.dryRun === true }),
      );
      return { status: input.dryRun === true ? 200 : 201, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/admin/hcp-licences/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const id = h.parse(UUID, ctx.params["id"]);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const licence = await getLicence(tx, id);
        if (licence === null) throw notFound(`no licence ${id}`);
        return { ...licence, events: await licenceEvents(tx, id) };
      });
      return { status: 200, body };
    },
  });

  router.add({
    method: "PATCH",
    pattern: "/v1/admin/hcp-licences/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const id = h.parse(UUID, ctx.params["id"]);
      const { reason, ...patch } = h.parse(AmendBody, ctx.body);
      const p = ctx.principal;
      const body = await h.inTenant(p, (tx) => amendLicence(tx, p.tenantId, id, patch, p.repProfileId, reason));
      if (body === null) throw notFound(`no licence ${id}`);
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/admin/hcp-licences/:id/revoke",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(RevokeBody, ctx.body);
      const p = ctx.principal;
      const body = await h.inTenant(p, (tx) => revokeLicence(tx, p.tenantId, id, p.repProfileId, input.reason));
      if (body === null) throw notFound(`no licence ${id}`);
      return { status: 200, body };
    },
  });
}
