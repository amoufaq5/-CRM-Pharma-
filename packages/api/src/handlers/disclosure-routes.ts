import { createHash } from "node:crypto";

import { z } from "zod";

import { requireAnyRole, type Principal } from "../principal.js";
import { ApiError, validationFailed } from "../problems.js";
import type { HandlerResult, RequestContext, Router } from "../router.js";
import { disclosureXlsx, EXCEL_BOM, EXPENSE_TREATMENTS, LINE_TREATMENTS, sha256Hex, TOV_COLUMNS } from "./disclosure.js";
import { XLSX_CONTENT_TYPE } from "./xlsx.js";
import {
  approveExport,
  computeDisclosure,
  consentHistory,
  discardExport,
  exportEvents,
  getExport,
  listExports,
  listExpenseTreatments,
  prepareExport,
  recordConsent,
  recordDownload,
  setExpenseTreatment,
  setLineClassification,
  setRecipientDetail,
} from "./disclosure-store.js";
import {
  CODE_DEADLINE,
  CODE_TEMPLATE,
  clearCountryDeadline,
  countryDeadlineFor,
  countryTemplateFor,
  DISCLOSURE_TEMPLATES,
  DISCLOSURE_WARNING_DAYS,
  disclosureYearStatus,
  isRealDeadline,
  listCountryDeadlines,
  setCountryDeadline,
} from "./disclosure-deadline.js";
import { getPolicy } from "./marketing.js";
import type { RouteHelpers } from "./taxonomy-routes.js";

/**
 * The transfers-of-value disclosure (0210, docs/ADR-0021).
 *
 * Every route is for compliance officers and administrators: the export names doctors and what was
 * spent on them, and preparing and approving it is a compliance act. A draft is prepared by one of
 * them and approved by another; a final export is immutable, and every download is recorded.
 */

type Ctx = RequestContext<Principal>;

const KEEPERS = ["compliance", "administrator"] as const;
const UUID = z.string().uuid();
const ERP_ID = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "not a valid ERP record id");
const YEAR = z.coerce.number().int().min(2015).max(2100);
const COUNTRY = z
  .string()
  .regex(/^[A-Za-z]{2}$/, "a two-letter ISO 3166 country code")
  .transform((v) => v.toUpperCase());
const CURRENCY = z.string().regex(/^[A-Z]{3}$/, "a three-letter ISO 4217 code");
const AMOUNT = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, "an amount with at most two decimals, zero or more");
const REASON = z.string().trim().min(10).max(1000);
const TEXT = (max: number) => z.string().trim().min(1).max(max);

const PreviewQuery = z
  .object({ year: YEAR, country: COUNTRY, currency: CURRENCY.optional(), rdAmount: AMOUNT.optional(), rdSource: TEXT(300).optional() })
  .strict()
  .refine((v) => (v.rdAmount === undefined) === (v.rdSource === undefined), {
    message: "rdAmount and rdSource are given together",
    path: ["rdSource"],
  });

const PrepareBody = z
  .object({
    year: z.number().int().min(2015).max(2100),
    country: COUNTRY,
    currency: CURRENCY.optional(),
    rdAmount: AMOUNT.optional(),
    rdSource: z.string().trim().min(3).max(300).optional(),
    supersedeReason: REASON.optional(),
  })
  .strict()
  .refine((v) => (v.rdAmount === undefined) === (v.rdSource === undefined), {
    message: "rdAmount and rdSource are given together",
    path: ["rdSource"],
  });

const ApproveBody = z.object({ note: z.string().trim().min(3).max(1000).optional() }).strict();
const DiscardBody = z.object({ reason: REASON }).strict();

const ConsentBody = z
  .object({
    erpContactId: ERP_ID,
    hcpName: TEXT(200),
    year: z.number().int().min(2015).max(2100),
    decision: z.enum(["granted", "refused", "withdrawn"]),
    evidenceReference: TEXT(300).optional(),
    reason: REASON,
  })
  .strict()
  .refine((v) => v.decision !== "granted" || v.evidenceReference !== undefined, {
    message: "a grant names its evidence: the signed form, the contract clause, the file",
    path: ["evidenceReference"],
  });

const RecipientBody = z
  .object({
    fullName: TEXT(200).nullable().optional(),
    city: TEXT(120).nullable().optional(),
    country: COUNTRY.nullable().optional(),
    address: TEXT(400).nullable().optional(),
    uniqueIdentifier: TEXT(64).nullable().optional(),
    reason: REASON,
  })
  .strict();

const DeadlineBody = z
  .object({
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31),
    template: z.enum(DISCLOSURE_TEMPLATES).optional(),
    reason: REASON,
  })
  .strict()
  .refine((b) => isRealDeadline(b.month, b.day), {
    message: "not a day every year has: 29 February and day 31 of a 30-day month are refused",
    path: ["day"],
  });

const TreatmentBody = z.object({ treatment: z.enum(EXPENSE_TREATMENTS), reason: REASON }).strict();

const LineBody = z
  .object({ treatment: z.enum(LINE_TREATMENTS), recipient: z.enum(["hcp", "hco"]).optional(), reason: REASON })
  .strict()
  .refine((v) => ((v.treatment === "fee_for_service" || v.treatment === "fee_for_service_expenses") === (v.recipient !== undefined)), {
    message: "a fee, or its related expenses, says whom it was paid to (hcp or hco); nothing else does",
    path: ["recipient"],
  });

/** `xlsx` (docs/ADR-0024): a native workbook made from the approved CSV, typed numbers and all. */
const FORMATS = ["csv", "excel", "xlsx", "note"] as const;

/** The currency an export is in: the one asked for, or the marketing policy's reporting currency. */
async function currencyFor(asked: string | undefined, tx: Parameters<Parameters<RouteHelpers["inTenant"]>[1]>[0]): Promise<string> {
  if (asked !== undefined) return asked;
  const c = (await getPolicy(tx)).reportingCurrency;
  if (c === null) {
    throw validationFailed(
      "no currency given and the company has no reporting currency under Marketing settings; name one (currency)",
      { currency: "required" },
    );
  }
  return c;
}

export function registerDisclosureRoutes(router: Router<Principal>, h: RouteHelpers): void {
  router.add({
    method: "GET",
    pattern: "/v1/disclosure/meta",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const body = await h.inTenant(ctx.principal, async (tx) => ({
        reportingCurrency: (await getPolicy(tx)).reportingCurrency,
        columns: TOV_COLUMNS,
        expenseTreatments: EXPENSE_TREATMENTS,
        lineTreatments: LINE_TREATMENTS,
        templates: ["efpia"],
      }));
      return { status: 200, body };
    },
  });

  // A disclosure computed and not stored: what a draft would hold now, with its issues.
  router.add({
    method: "GET",
    pattern: "/v1/disclosure/preview",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const q = h.parse(PreviewQuery, Object.fromEntries(ctx.query.entries()));
      const body = await h.inTenant(ctx.principal, async (tx) =>
        computeDisclosure(tx, {
          year: q.year,
          country: q.country,
          currency: await currencyFor(q.currency, tx),
          rd: q.rdAmount !== undefined && q.rdSource !== undefined ? { amount: q.rdAmount, source: q.rdSource } : null,
        }),
      );
      return { status: 200, body };
    },
  });

  // Everyone the company transferred value to in a year, in every country, with consent and details.
  router.add({
    method: "GET",
    pattern: "/v1/disclosure/recipients",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const q = h.parse(z.object({ year: YEAR, currency: CURRENCY.optional() }).strict(), Object.fromEntries(ctx.query.entries()));
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const r = await computeDisclosure(tx, { year: q.year, country: null, currency: await currencyFor(q.currency, tx), rd: null });
        return { year: q.year, currency: r.currency, recipients: r.recipients, issues: r.issues };
      });
      return { status: 200, body };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/disclosure/recipients/:kind/:erpId",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const kind = h.parse(z.enum(["hcp", "hco"]), ctx.params["kind"]);
      const erpId = h.parse(ERP_ID, ctx.params["erpId"]);
      const input = h.parse(RecipientBody, ctx.body);
      await h.asChange(ctx.principal, input.reason, (tx) =>
        setRecipientDetail(tx, {
          tenantId: ctx.principal.tenantId,
          kind,
          erpId,
          fullName: input.fullName ?? null,
          city: input.city ?? null,
          country: input.country ?? null,
          address: input.address ?? null,
          uniqueIdentifier: input.uniqueIdentifier ?? null,
        }),
      );
      return { status: 200, body: { kind, erpId } };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/disclosure/consents",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const q = h.parse(z.object({ contact: ERP_ID.optional(), year: YEAR.optional() }).strict(), Object.fromEntries(ctx.query.entries()));
      const data = await h.inTenant(ctx.principal, (tx) => consentHistory(tx, { erpContactId: q.contact ?? null, year: q.year ?? null }));
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/disclosure/consents",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const input = h.parse(ConsentBody, ctx.body);
      const body = await h.inTenant(ctx.principal, (tx) =>
        recordConsent(tx, {
          tenantId: ctx.principal.tenantId,
          erpContactId: input.erpContactId,
          hcpName: input.hcpName,
          year: input.year,
          decision: input.decision,
          evidenceReference: input.evidenceReference ?? null,
          reason: input.reason,
          recordedBy: ctx.principal.repProfileId,
        }),
      );
      return { status: 201, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/disclosure/expense-treatments",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const data = await h.inTenant(ctx.principal, (tx) => listExpenseTreatments(tx));
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/disclosure/expense-treatments/:category",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const category = h.parse(z.string().min(1).max(100), ctx.params["category"]);
      const input = h.parse(TreatmentBody, ctx.body);
      await h.asChange(ctx.principal, input.reason, (tx) => setExpenseTreatment(tx, ctx.principal.tenantId, category, input.treatment));
      return { status: 200, body: { category, treatment: input.treatment } };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/disclosure/lines/:source/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const source = h.parse(z.enum(["marketing", "expense"]), ctx.params["source"]);
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(LineBody, ctx.body);
      await h.asChange(ctx.principal, input.reason, (tx) =>
        setLineClassification(tx, {
          tenantId: ctx.principal.tenantId,
          source,
          sourceId: id,
          treatment: input.treatment,
          recipient: input.recipient ?? null,
        }),
      );
      return { status: 200, body: { source, id, treatment: input.treatment, recipient: input.recipient ?? null } };
    },
  });

  // ---- deadlines per country (0270, docs/ADR-0027) ------------------------------------------

  /**
   * The code's deadline, the company's own per country, and — for a `year` — where each of that
   * year's countries stands against its deadline, whatever the reminder's window.
   */
  router.add({
    method: "GET",
    pattern: "/v1/disclosure/deadlines",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const q = h.parse(z.object({ year: YEAR.optional() }).strict(), Object.fromEntries(ctx.query.entries()));
      const today = new Date().toISOString().slice(0, 10);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const countries = await listCountryDeadlines(tx);
        const base = { code: { ...CODE_DEADLINE, template: CODE_TEMPLATE }, warningDays: DISCLOSURE_WARNING_DAYS, countries };
        if (q.year === undefined) return { ...base, year: null };
        const s = await disclosureYearStatus(tx, q.year, today, countries, { whateverTheWindow: true });
        return {
          ...base,
          year: {
            year: s.year,
            stage: s.stage,
            unplaced: s.unplaced,
            countries: s.countries.map((c) => ({
              country: c,
              deadline: countryDeadlineFor(q.year!, c, countries),
              template: countryTemplateFor(c, countries),
              national: countries.some((x) => x.country === c),
              final: s.finalCountries.includes(c),
            })),
            groups: s.groups,
          },
        };
      });
      return { status: 200, body };
    },
  });

  router.add({
    method: "PUT",
    pattern: "/v1/disclosure/deadlines/:country",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const country = h.parse(COUNTRY, ctx.params["country"]);
      const input = h.parse(DeadlineBody, ctx.body);
      const template = input.template ?? CODE_TEMPLATE;
      await h.asChange(ctx.principal, input.reason, (tx) =>
        setCountryDeadline(tx, ctx.principal.tenantId, { country, month: input.month, day: input.day, template }),
      );
      return { status: 200, body: { country, month: input.month, day: input.day, template } };
    },
  });

  /** Returns a country to the code's date. The reason travels in the body, never the query string. */
  router.add({
    method: "DELETE",
    pattern: "/v1/disclosure/deadlines/:country",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const country = h.parse(COUNTRY, ctx.params["country"]);
      const input = h.parse(z.object({ reason: REASON }).strict(), ctx.body);
      const cleared = await h.asChange(ctx.principal, input.reason, (tx) => clearCountryDeadline(tx, country));
      if (!cleared) throw new ApiError("not_found", `${country} has no deadline of its own; it is due on the code's date`);
      return { status: 200, body: { country, cleared: true } };
    },
  });

  // ---- exports ---------------------------------------------------------------------------------

  router.add({
    method: "GET",
    pattern: "/v1/disclosure/exports",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const q = h.parse(z.object({ year: YEAR.optional(), country: COUNTRY.optional() }).strict(), Object.fromEntries(ctx.query.entries()));
      const data = await h.inTenant(ctx.principal, (tx) => listExports(tx, { year: q.year ?? null, country: q.country ?? null }));
      return { status: 200, body: { data } };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/disclosure/exports",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const input = h.parse(PrepareBody, ctx.body);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const id = await prepareExport(tx, {
          tenantId: ctx.principal.tenantId,
          year: input.year,
          country: input.country,
          currency: await currencyFor(input.currency, tx),
          rd: input.rdAmount !== undefined && input.rdSource !== undefined ? { amount: input.rdAmount, source: input.rdSource } : null,
          preparedBy: ctx.principal.repProfileId,
          supersedeReason: input.supersedeReason ?? null,
        });
        const e = await getExport(tx, id);
        return { ...e.row, content: e.content };
      });
      return { status: 201, body };
    },
  });

  router.add({
    method: "GET",
    pattern: "/v1/disclosure/exports/:id",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const id = h.parse(UUID, ctx.params["id"]);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        const e = await getExport(tx, id);
        return { ...e.row, content: e.content, events: await exportEvents(tx, id) };
      });
      return { status: 200, body };
    },
  });

  // The file. A final export is served exactly as approved; a draft carries a first line saying it is
  // a draft, so a copy that escapes cannot be mistaken for a publication. Every download is recorded.
  router.add({
    method: "GET",
    pattern: "/v1/disclosure/exports/:id/file",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const id = h.parse(UUID, ctx.params["id"]);
      const { format } = h.parse(z.object({ format: z.enum(FORMATS).optional() }).strict(), Object.fromEntries(ctx.query.entries()));
      const f = format ?? "csv";
      const out = await h.inTenant(ctx.principal, async (tx) => {
        const e = await getExport(tx, id);
        // The stored CSV is what the digest was taken of; a file built from bytes that no longer hash
        // to it would be a file nobody approved, so it is refused rather than served — and, refused,
        // it is not recorded as downloaded. The note is built from the content, not the CSV.
        if (f !== "note" && sha256Hex(e.csv) !== e.row.contentSha256) {
          throw new ApiError(
            "signature_mismatch",
            `export ${e.row.id}: the stored file no longer matches its recorded digest ${e.row.contentSha256}; nothing is served`,
          );
        }
        await recordDownload(tx, ctx.principal.tenantId, id, ctx.principal.repProfileId, e.row.contentSha256, f);
        return e;
      });
      const base = `transfers-of-value-${out.row.reportingYear}-${out.row.country}-${out.row.currency}${out.row.status === "final" ? "" : `-${out.row.status.toUpperCase()}`}`;
      const draftLine = out.row.status === "final" ? "" : `${out.row.status.toUpperCase()} - not approved; do not publish. Export ${out.row.id}\r\n`;
      if (f === "note") {
        return {
          status: 200,
          body: draftLine + out.content.methodology.join("\r\n\r\n") + "\r\n",
          headers: { "content-type": "text/plain; charset=utf-8", "content-disposition": `attachment; filename="${base}-note.txt"`, "x-content-sha256": out.row.contentSha256 },
        };
      }
      if (f === "xlsx") {
        const bytes = disclosureXlsx(out.csv, draftLine === "" ? null : draftLine.trimEnd());
        return {
          status: 200,
          body: bytes,
          headers: {
            "content-type": XLSX_CONTENT_TYPE,
            "content-disposition": `attachment; filename="${base}.xlsx"`,
            // The approved content's digest, as for every format, and this file's own beside it.
            "x-content-sha256": out.row.contentSha256,
            "x-file-sha256": createHash("sha256").update(bytes).digest("hex"),
          },
        };
      }
      const csv = draftLine + out.csv;
      return {
        status: 200,
        body: f === "excel" ? EXCEL_BOM + csv : csv,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="${base}${f === "excel" ? "-excel" : ""}.csv"`,
          "x-content-sha256": out.row.contentSha256,
        },
      };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/disclosure/exports/:id/approve",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(ApproveBody, ctx.body ?? {});
      const body = await h.inTenant(ctx.principal, async (tx) => {
        await approveExport(tx, { tenantId: ctx.principal.tenantId, id, approver: ctx.principal.repProfileId, note: input.note ?? null });
        const e = await getExport(tx, id);
        return { ...e.row, content: e.content, events: await exportEvents(tx, id) };
      });
      return { status: 200, body };
    },
  });

  router.add({
    method: "POST",
    pattern: "/v1/disclosure/exports/:id/discard",
    handler: async (ctx: Ctx): Promise<HandlerResult> => {
      requireAnyRole(ctx.principal, KEEPERS);
      const id = h.parse(UUID, ctx.params["id"]);
      const input = h.parse(DiscardBody, ctx.body);
      const body = await h.inTenant(ctx.principal, async (tx) => {
        await discardExport(tx, { tenantId: ctx.principal.tenantId, id, actor: ctx.principal.repProfileId, reason: input.reason });
        const e = await getExport(tx, id);
        return { ...e.row, events: await exportEvents(tx, id) };
      });
      return { status: 200, body };
    },
  });
}
