import type { PoolClient } from "pg";

import { ApiError, forbidden, notFound, validationFailed } from "../problems.js";
import {
  blockingIssues,
  buildDisclosure,
  disclosureCsv,
  sha256Hex,
  type ConsentDecision,
  type DisclosureInput,
  type DisclosureResult,
  type ExpenseTreatment,
  type LineTreatment,
  type RecipientDetail,
  type RecipientKind,
  type SourceLine,
} from "./disclosure.js";
import { REPORTABLE_CLAIM_STATES, type RateLeg, type RateSource } from "./marketing.js";

const conflictError = (detail: string): ApiError => new ApiError("conflict", detail);

/**
 * Reads and writes for the transfers-of-value disclosure (0210, docs/ADR-0021). Every read runs in
 * the caller's tenant context; row-level security confines it.
 */

export interface DisclosureParams {
  readonly year: number;
  readonly country: string | null;
  readonly currency: string;
  readonly rd: { readonly amount: string; readonly source: string } | null;
}

/** Everything `buildDisclosure` needs for a year, read in one transaction. */
export async function loadDisclosureInput(tx: PoolClient, p: DisclosureParams): Promise<DisclosureInput> {
  const from = `${p.year}-01-01`;
  const to = `${p.year}-12-31`;
  const { rows } = await tx.query<{
    source: "marketing" | "expense";
    id: string;
    on_date: string;
    erp_contact_id: string;
    erp_account_id: string;
    hcp_name: string;
    amount: string;
    currency: string;
    converted: string | null;
    tov_category: string | null;
    paid_to: "hcp" | "hco" | "third_party" | null;
    hcp_country: string | null;
    crm_category: string | null;
    expense_treatment: ExpenseTreatment | null;
    cls_treatment: LineTreatment | null;
    cls_recipient: RecipientKind | null;
    rate: string | null;
    rate_on: string | null;
    rate_source: RateSource | null;
    rate_via: string | null;
    rate_legs: RateLeg[] | null;
  }>(
    // Each line's rate is asked once, in the outer query, so its basis travels with it and a
    // transfer converted through other currencies is stored with its legs (docs/ADR-0026).
    `SELECT x.source, x.id, x.on_date::text AS on_date, x.erp_contact_id, x.erp_account_id, x.hcp_name, x.amount::text AS amount,
            x.currency, (x.amount * fx.rate)::numeric(14,2)::text AS converted,
            x.tov_category, x.paid_to, x.hcp_country, x.crm_category, x.expense_treatment, x.cls_treatment, x.cls_recipient,
            fx.rate::text AS rate, fx.rate_on::text AS rate_on, fx.source AS rate_source, fx.via AS rate_via, fx.legs AS rate_legs
       FROM (
     SELECT 'marketing' AS source, r.id::text AS id, r.actual_on AS on_date, r.erp_contact_id::text AS erp_contact_id,
            r.erp_account_id::text AS erp_account_id, r.hcp_name, r.actual_cost AS amount, r.actual_currency::text AS currency,
            r.tov_category, r.paid_to, r.hcp_country::text AS hcp_country, NULL::text AS crm_category, NULL::text AS expense_treatment,
            lc.treatment AS cls_treatment, lc.recipient AS cls_recipient
       FROM crm.marketing_request r
       LEFT JOIN crm.tov_line_classification lc
         ON lc.tenant_id = r.tenant_id AND lc.source = 'marketing' AND lc.source_id = r.id
      WHERE r.state = 'completed' AND r.actual_on BETWEEN $2::date AND $3::date
     UNION ALL
     SELECT 'expense', c.id::text, c.incurred_on, c.erp_contact_id::text, c.erp_account_id::text,
            c.hcp_name, c.amount, c.currency::text,
            NULL, NULL, NULL, c.crm_category, t.treatment,
            lc.treatment, lc.recipient
       FROM crm.expense_claim c
       LEFT JOIN crm.tov_expense_treatment t ON t.tenant_id = c.tenant_id AND t.crm_category = c.crm_category
       LEFT JOIN crm.tov_line_classification lc
         ON lc.tenant_id = c.tenant_id AND lc.source = 'expense' AND lc.source_id = c.id
      WHERE c.erp_contact_id IS NOT NULL AND c.state = ANY ($4::text[])
        AND c.incurred_on BETWEEN $2::date AND $3::date
        AND NOT EXISTS (SELECT 1 FROM crm.marketing_request x WHERE x.tenant_id = c.tenant_id AND x.expense_claim_id = c.id)
       ) x
       LEFT JOIN LATERAL crm.fx_quote(x.currency, $1, x.on_date) fx ON true
      ORDER BY x.on_date, x.source, x.id`,
    [p.currency, from, to, REPORTABLE_CLAIM_STATES],
  );
  const lines: SourceLine[] = rows.map((r) => ({
    source: r.source,
    id: r.id,
    on: r.on_date,
    erpContactId: r.erp_contact_id,
    erpAccountId: r.erp_account_id,
    hcpName: r.hcp_name,
    amount: r.amount,
    currency: r.currency,
    converted: r.converted,
    ...(r.source === "marketing"
      ? { tovCategory: r.tov_category ?? "other", paidTo: r.paid_to ?? "third_party", hcpCountry: r.hcp_country }
      : { crmCategory: r.crm_category ?? "", expenseTreatment: r.expense_treatment }),
    classification: r.cls_treatment === null ? null : { treatment: r.cls_treatment, recipient: r.cls_recipient },
    ...(r.rate_source === "triangulated" && r.rate !== null && r.rate_on !== null && r.rate_via !== null && r.rate_legs !== null
      ? { triangulated: { rate: r.rate, rateOn: r.rate_on, via: r.rate_via, legs: r.rate_legs } }
      : {}),
  }));

  const contacts = [...new Set(lines.map((l) => l.erpContactId))];
  const accounts = [...new Set(lines.map((l) => l.erpAccountId))];

  const details = new Map<string, RecipientDetail>();
  for (const d of (
    await tx.query<{
      recipient_kind: RecipientKind;
      erp_id: string;
      full_name: string | null;
      city: string | null;
      country: string | null;
      address: string | null;
      unique_identifier: string | null;
    }>(
      `SELECT recipient_kind, COALESCE(erp_contact_id, erp_account_id)::text AS erp_id, full_name, city, country::text, address,
              unique_identifier
         FROM crm.tov_recipient`,
    )
  ).rows) {
    details.set(`${d.recipient_kind}:${d.erp_id}`, {
      fullName: d.full_name,
      city: d.city,
      country: d.country,
      address: d.address,
      uniqueIdentifier: d.unique_identifier,
    });
  }

  const contactNames = new Map<string, { name: string | null }>();
  if (contacts.length > 0) {
    for (const c of (
      await tx.query<{ erp_contact_id: string; name: string | null }>(
        `SELECT erp_contact_id::text,
                CASE WHEN name_withheld THEN NULL ELSE NULLIF(btrim(concat_ws(' ', given_name, family_name)), '') END AS name
           FROM crm.contact_snapshot WHERE erp_contact_id::text = ANY ($1::text[])`,
        [contacts],
      )
    ).rows) {
      contactNames.set(c.erp_contact_id, { name: c.name });
    }
  }

  const accountMap = new Map<string, { name: string; legalName: string | null; country: string | null }>();
  if (accounts.length > 0) {
    for (const a of (
      await tx.query<{ erp_account_id: string; name: string; legal_name: string | null; country: string | null }>(
        `SELECT erp_account_id::text, name, legal_name, country::text
           FROM crm.account_snapshot WHERE erp_account_id::text = ANY ($1::text[])`,
        [accounts],
      )
    ).rows) {
      accountMap.set(a.erp_account_id, { name: a.name, legalName: a.legal_name, country: a.country?.trim() || null });
    }
  }

  const consent = new Map<string, ConsentDecision>();
  if (contacts.length > 0) {
    for (const c of (
      await tx.query<{ erp_contact_id: string; decision: ConsentDecision }>(
        `SELECT DISTINCT ON (erp_contact_id) erp_contact_id::text, decision
           FROM crm.tov_consent
          WHERE reporting_year = $1 AND erp_contact_id::text = ANY ($2::text[])
          ORDER BY erp_contact_id, recorded_at DESC, id DESC`,
        [p.year, contacts],
      )
    ).rows) {
      consent.set(c.erp_contact_id, c.decision);
    }
  }

  const samples = (
    await tx.query<{ n: string; q: string }>(
      `SELECT count(*)::text AS n, COALESCE(sum(quantity), 0)::text AS q
         FROM crm.sample_transaction
        WHERE kind = 'disbursement' AND (occurred_at AT TIME ZONE 'UTC')::date BETWEEN $1::date AND $2::date`,
      [from, to],
    )
  ).rows[0]!;

  return {
    year: p.year,
    country: p.country,
    currency: p.currency,
    rd: p.rd,
    lines,
    details,
    contactNames,
    accounts: accountMap,
    consent,
    excludedSamples: { lines: Number(samples.n), quantity: samples.q },
  };
}

export async function computeDisclosure(tx: PoolClient, p: DisclosureParams): Promise<DisclosureResult> {
  return buildDisclosure(await loadDisclosureInput(tx, p));
}

// ---------------------------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------------------------

export interface ExportRow {
  readonly id: string;
  readonly reportingYear: number;
  readonly country: string;
  readonly currency: string;
  readonly template: "efpia";
  readonly status: "draft" | "final" | "discarded";
  readonly preparedBy: string;
  readonly preparedByName: string;
  readonly preparedAt: string;
  readonly rdAmount: string | null;
  readonly rdSource: string | null;
  readonly contentSha256: string;
  readonly blockingIssues: number;
  readonly approvedBy: string | null;
  readonly approvedByName: string | null;
  readonly approvedAt: string | null;
  readonly approvalNote: string | null;
  readonly discardedBy: string | null;
  readonly discardedAt: string | null;
  readonly discardReason: string | null;
  readonly supersedesId: string | null;
  readonly supersedeReason: string | null;
  /** True for the final export no later final export supersedes. */
  readonly current: boolean;
}

const EXPORT_COLUMNS = `
  d.id::text, d.reporting_year, d.country::text, d.currency::text, d.template, d.status,
  d.prepared_by::text, pb.display_name AS prepared_by_name, d.prepared_at, d.rd_amount::text, d.rd_source,
  d.content_sha256, d.blocking_issues, d.approved_by::text, ab.display_name AS approved_by_name, d.approved_at,
  d.approval_note, d.discarded_by::text, d.discarded_at, d.discard_reason, d.supersedes_id::text, d.supersede_reason,
  (d.status = 'final' AND NOT EXISTS (SELECT 1 FROM crm.tov_disclosure s
                                       WHERE s.tenant_id = d.tenant_id AND s.supersedes_id = d.id AND s.status = 'final')) AS current`;
const EXPORT_FROM = `
  FROM crm.tov_disclosure d
  JOIN crm.rep_profile pb ON pb.tenant_id = d.tenant_id AND pb.id = d.prepared_by
  LEFT JOIN crm.rep_profile ab ON ab.tenant_id = d.tenant_id AND ab.id = d.approved_by`;

interface RawExport {
  id: string;
  reporting_year: number;
  country: string;
  currency: string;
  template: "efpia";
  status: "draft" | "final" | "discarded";
  prepared_by: string;
  prepared_by_name: string;
  prepared_at: Date;
  rd_amount: string | null;
  rd_source: string | null;
  content_sha256: string;
  blocking_issues: number;
  approved_by: string | null;
  approved_by_name: string | null;
  approved_at: Date | null;
  approval_note: string | null;
  discarded_by: string | null;
  discarded_at: Date | null;
  discard_reason: string | null;
  supersedes_id: string | null;
  supersede_reason: string | null;
  current: boolean;
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

function exportRow(r: RawExport): ExportRow {
  return {
    id: r.id,
    reportingYear: r.reporting_year,
    country: r.country,
    currency: r.currency,
    template: r.template,
    status: r.status,
    preparedBy: r.prepared_by,
    preparedByName: r.prepared_by_name,
    preparedAt: r.prepared_at.toISOString(),
    rdAmount: r.rd_amount,
    rdSource: r.rd_source,
    contentSha256: r.content_sha256,
    blockingIssues: r.blocking_issues,
    approvedBy: r.approved_by,
    approvedByName: r.approved_by_name,
    approvedAt: iso(r.approved_at),
    approvalNote: r.approval_note,
    discardedBy: r.discarded_by,
    discardedAt: iso(r.discarded_at),
    discardReason: r.discard_reason,
    supersedesId: r.supersedes_id,
    supersedeReason: r.supersede_reason,
    current: r.current,
  };
}

export async function listExports(tx: PoolClient, q: { readonly year: number | null; readonly country: string | null }): Promise<ExportRow[]> {
  const { rows } = await tx.query<RawExport>(
    `SELECT ${EXPORT_COLUMNS} ${EXPORT_FROM}
      WHERE ($1::int IS NULL OR d.reporting_year = $1) AND ($2::text IS NULL OR d.country = $2)
      ORDER BY d.reporting_year DESC, d.country, d.prepared_at DESC`,
    [q.year, q.country],
  );
  return rows.map(exportRow);
}

export async function getExport(
  tx: PoolClient,
  id: string,
): Promise<{ readonly row: ExportRow; readonly content: DisclosureResult; readonly csv: string }> {
  const { rows } = await tx.query<RawExport & { content: DisclosureResult; csv: string }>(
    `SELECT ${EXPORT_COLUMNS}, d.content, d.csv ${EXPORT_FROM} WHERE d.id = $1`,
    [id],
  );
  const r = rows[0];
  if (r === undefined) throw notFound(`no disclosure export ${id}`);
  return { row: exportRow(r), content: r.content, csv: r.csv };
}

export async function exportEvents(
  tx: PoolClient,
  id: string,
): Promise<{ kind: string; actor: string; actorName: string; detail: string | null; contentSha256: string; at: string }[]> {
  const { rows } = await tx.query<{ kind: string; actor: string; actor_name: string; detail: string | null; content_sha256: string; at: Date }>(
    `SELECT e.kind, e.actor::text, rp.display_name AS actor_name, e.detail, e.content_sha256, e.at
       FROM crm.tov_disclosure_event e
       JOIN crm.rep_profile rp ON rp.tenant_id = e.tenant_id AND rp.id = e.actor
      WHERE e.disclosure_id = $1 ORDER BY e.at, e.id`,
    [id],
  );
  return rows.map((e) => ({ kind: e.kind, actor: e.actor, actorName: e.actor_name, detail: e.detail, contentSha256: e.content_sha256, at: e.at.toISOString() }));
}

async function recordEvent(
  tx: PoolClient,
  tenantId: string,
  disclosureId: string,
  kind: "prepared" | "approved" | "discarded" | "downloaded",
  actor: string,
  sha: string,
  detail: string | null,
): Promise<void> {
  await tx.query(
    `INSERT INTO crm.tov_disclosure_event (tenant_id, disclosure_id, kind, actor, detail, content_sha256)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [tenantId, disclosureId, kind, actor, detail, sha],
  );
}

/** The final export of a year and country that nothing supersedes, if any. */
async function currentFinal(tx: PoolClient, year: number, country: string): Promise<string | null> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT d.id::text FROM crm.tov_disclosure d
      WHERE d.reporting_year = $1 AND d.country = $2 AND d.template = 'efpia' AND d.status = 'final'
        AND NOT EXISTS (SELECT 1 FROM crm.tov_disclosure s
                         WHERE s.tenant_id = d.tenant_id AND s.supersedes_id = d.id AND s.status = 'final')`,
    [year, country],
  );
  return rows[0]?.id ?? null;
}

/**
 * Prepares a draft: computes the disclosure, stores it with its CSV and the CSV's digest, and
 * records who prepared it. A year and country that already has a final export takes a correction
 * reason, and the draft names the export it would supersede.
 */
export async function prepareExport(
  tx: PoolClient,
  q: DisclosureParams & {
    readonly tenantId: string;
    readonly country: string;
    readonly preparedBy: string;
    readonly supersedeReason: string | null;
  },
): Promise<string> {
  const existing = await currentFinal(tx, q.year, q.country);
  if (existing !== null && q.supersedeReason === null) {
    throw validationFailed(
      `${q.country} ${q.year} already has a final disclosure (${existing}); a new export corrects it, so say why (supersedeReason)`,
      { supersedeReason: "required" },
    );
  }
  if (existing === null && q.supersedeReason !== null) {
    throw validationFailed(`${q.country} ${q.year} has no final disclosure to correct; leave supersedeReason out`, {
      supersedeReason: "unexpected",
    });
  }
  const result = await computeDisclosure(tx, q);
  const csv = disclosureCsv(result);
  const sha = sha256Hex(csv);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO crm.tov_disclosure
       (tenant_id, reporting_year, country, currency, prepared_by, rd_amount, rd_source, content, csv, content_sha256,
        blocking_issues, supersedes_id, supersede_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id::text`,
    [
      q.tenantId, q.year, q.country, q.currency, q.preparedBy, q.rd?.amount ?? null, q.rd?.source ?? null,
      JSON.stringify(result), csv, sha, blockingIssues(result), existing, existing === null ? null : q.supersedeReason,
    ],
  );
  const id = rows[0]!.id;
  await recordEvent(tx, q.tenantId, id, "prepared", q.preparedBy, sha, null);
  return id;
}

/**
 * Approves a draft, making it final and immutable. Refused to the person who prepared it, while it
 * has blocking issues, and when the records it was computed from have changed since: the draft is
 * recomputed and its CSV compared byte for byte, so what becomes final is what the records say now
 * and what the approver was shown.
 */
export async function approveExport(
  tx: PoolClient,
  q: { readonly tenantId: string; readonly id: string; readonly approver: string; readonly note: string | null },
): Promise<void> {
  const { row } = await getExport(tx, q.id);
  // Lock the row so a second approver waits for the first and then sees a final export.
  await tx.query("SELECT 1 FROM crm.tov_disclosure WHERE id = $1 FOR UPDATE", [q.id]);
  const locked = await getExport(tx, q.id);
  if (locked.row.status !== "draft") throw conflictError(`disclosure export ${q.id} is ${locked.row.status}; only a draft can be approved`);
  if (row.preparedBy === q.approver) {
    throw forbidden("a disclosure export may not be approved by the person who prepared it");
  }
  if (row.blockingIssues > 0) {
    throw conflictError(
      `disclosure export ${q.id} has ${row.blockingIssues} blocking issue(s); resolve them and prepare a new export`,
    );
  }
  const fresh = await computeDisclosure(tx, {
    year: row.reportingYear,
    country: row.country,
    currency: row.currency,
    rd: row.rdAmount === null || row.rdSource === null ? null : { amount: row.rdAmount, source: row.rdSource },
  });
  const sha = sha256Hex(disclosureCsv(fresh));
  if (sha !== row.contentSha256) {
    throw conflictError(
      `the records behind disclosure export ${q.id} have changed since it was prepared (${row.preparedAt}); discard it and prepare a new export, so that what is approved is what the records say`,
    );
  }
  await tx.query(
    `UPDATE crm.tov_disclosure SET status = 'final', approved_by = $2, approved_at = clock_timestamp(), approval_note = $3
      WHERE id = $1`,
    [q.id, q.approver, q.note],
  );
  await recordEvent(tx, q.tenantId, q.id, "approved", q.approver, row.contentSha256, q.note);
}

export async function discardExport(
  tx: PoolClient,
  q: { readonly tenantId: string; readonly id: string; readonly actor: string; readonly reason: string },
): Promise<void> {
  await tx.query("SELECT 1 FROM crm.tov_disclosure WHERE id = $1 FOR UPDATE", [q.id]);
  const { row } = await getExport(tx, q.id);
  if (row.status !== "draft") throw conflictError(`disclosure export ${q.id} is ${row.status}; only a draft can be discarded`);
  await tx.query(
    `UPDATE crm.tov_disclosure SET status = 'discarded', discarded_by = $2, discarded_at = clock_timestamp(), discard_reason = $3
      WHERE id = $1`,
    [q.id, q.actor, q.reason],
  );
  await recordEvent(tx, q.tenantId, q.id, "discarded", q.actor, row.contentSha256, q.reason);
}

export async function recordDownload(tx: PoolClient, tenantId: string, id: string, actor: string, sha: string, format: string): Promise<void> {
  await recordEvent(tx, tenantId, id, "downloaded", actor, sha, format);
}

// ---------------------------------------------------------------------------------------------
// Consent, recipient details, expense treatments, line classifications
// ---------------------------------------------------------------------------------------------

export async function recordConsent(
  tx: PoolClient,
  q: {
    readonly tenantId: string;
    readonly erpContactId: string;
    readonly hcpName: string;
    readonly year: number;
    readonly decision: ConsentDecision;
    readonly evidenceReference: string | null;
    readonly reason: string;
    readonly recordedBy: string;
  },
): Promise<{ id: string }> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO crm.tov_consent (tenant_id, erp_contact_id, hcp_name, reporting_year, decision, evidence_reference, reason, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::text`,
    [q.tenantId, q.erpContactId, q.hcpName, q.year, q.decision, q.evidenceReference, q.reason, q.recordedBy],
  );
  return rows[0]!;
}

export async function consentHistory(
  tx: PoolClient,
  q: { readonly erpContactId: string | null; readonly year: number | null },
): Promise<
  {
    id: string;
    erpContactId: string;
    hcpName: string;
    year: number;
    decision: ConsentDecision;
    evidenceReference: string | null;
    reason: string;
    recordedBy: string;
    recordedByName: string;
    recordedAt: string;
  }[]
> {
  const { rows } = await tx.query<{
    id: string;
    erp_contact_id: string;
    hcp_name: string;
    reporting_year: number;
    decision: ConsentDecision;
    evidence_reference: string | null;
    reason: string;
    recorded_by: string;
    recorded_by_name: string;
    recorded_at: Date;
  }>(
    `SELECT c.id::text, c.erp_contact_id::text, c.hcp_name, c.reporting_year, c.decision, c.evidence_reference, c.reason,
            c.recorded_by::text, rp.display_name AS recorded_by_name, c.recorded_at
       FROM crm.tov_consent c
       JOIN crm.rep_profile rp ON rp.tenant_id = c.tenant_id AND rp.id = c.recorded_by
      WHERE ($1::text IS NULL OR c.erp_contact_id::text = $1) AND ($2::int IS NULL OR c.reporting_year = $2)
      ORDER BY c.recorded_at DESC, c.id DESC
      LIMIT 500`,
    [q.erpContactId, q.year],
  );
  return rows.map((r) => ({
    id: r.id,
    erpContactId: r.erp_contact_id,
    hcpName: r.hcp_name,
    year: r.reporting_year,
    decision: r.decision,
    evidenceReference: r.evidence_reference,
    reason: r.reason,
    recordedBy: r.recorded_by,
    recordedByName: r.recorded_by_name,
    recordedAt: r.recorded_at.toISOString(),
  }));
}

/** Sets a recipient's disclosure details. The caller's transaction carries the attribution (0061). */
export async function setRecipientDetail(
  tx: PoolClient,
  q: { readonly tenantId: string; readonly kind: RecipientKind; readonly erpId: string } & RecipientDetail,
): Promise<void> {
  const conflict = q.kind === "hcp" ? "(tenant_id, erp_contact_id) WHERE recipient_kind = 'hcp'" : "(tenant_id, erp_account_id) WHERE recipient_kind = 'hco'";
  await tx.query(
    `INSERT INTO crm.tov_recipient (tenant_id, recipient_kind, erp_contact_id, erp_account_id, full_name, city, country, address, unique_identifier)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT ${conflict} DO UPDATE SET
       full_name = EXCLUDED.full_name, city = EXCLUDED.city, country = EXCLUDED.country, address = EXCLUDED.address,
       unique_identifier = EXCLUDED.unique_identifier, updated_at = now()`,
    [
      q.tenantId, q.kind, q.kind === "hcp" ? q.erpId : null, q.kind === "hco" ? q.erpId : null,
      q.fullName, q.city, q.country, q.address, q.uniqueIdentifier,
    ],
  );
}

export async function listExpenseTreatments(
  tx: PoolClient,
): Promise<{ category: string; treatment: ExpenseTreatment | null; claimsNamingDoctors: number }[]> {
  const { rows } = await tx.query<{ category: string; treatment: ExpenseTreatment | null; n: string }>(
    `WITH cats AS (
       SELECT crm_category AS category FROM crm.expense_account_map
       UNION SELECT crm_category FROM crm.expense_claim WHERE erp_contact_id IS NOT NULL
       UNION SELECT crm_category FROM crm.tov_expense_treatment)
     SELECT cats.category, t.treatment,
            (SELECT count(*) FROM crm.expense_claim c WHERE c.crm_category = cats.category AND c.erp_contact_id IS NOT NULL)::text AS n
       FROM cats LEFT JOIN crm.tov_expense_treatment t ON t.crm_category = cats.category
      ORDER BY cats.category`,
  );
  return rows.map((r) => ({ category: r.category, treatment: r.treatment, claimsNamingDoctors: Number(r.n) }));
}

export async function setExpenseTreatment(tx: PoolClient, tenantId: string, category: string, treatment: ExpenseTreatment): Promise<void> {
  await tx.query(
    `INSERT INTO crm.tov_expense_treatment (tenant_id, crm_category, treatment) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, crm_category) DO UPDATE SET treatment = EXCLUDED.treatment, updated_at = now()`,
    [tenantId, category, treatment],
  );
}

/** Compliance's decision about one line. The line must exist in this tenant. */
export async function setLineClassification(
  tx: PoolClient,
  q: {
    readonly tenantId: string;
    readonly source: "marketing" | "expense";
    readonly sourceId: string;
    readonly treatment: LineTreatment;
    readonly recipient: RecipientKind | null;
  },
): Promise<void> {
  const table = q.source === "marketing" ? "crm.marketing_request" : "crm.expense_claim";
  const { rows } = await tx.query(`SELECT 1 FROM ${table} WHERE id = $1`, [q.sourceId]);
  if (rows.length === 0) throw notFound(`no ${q.source === "marketing" ? "marketing request" : "expense claim"} ${q.sourceId}`);
  await tx.query(
    `INSERT INTO crm.tov_line_classification (tenant_id, source, source_id, treatment, recipient) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, source, source_id) DO UPDATE SET treatment = EXCLUDED.treatment, recipient = EXCLUDED.recipient, updated_at = now()`,
    [q.tenantId, q.source, q.sourceId, q.treatment, q.recipient],
  );
}
