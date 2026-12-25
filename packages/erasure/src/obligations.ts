/**
 * The retention-obligation vocabulary, and which half of it is not ours.
 *
 * Mirrors `crm.retention_obligations()` (migrations 0051, 0212 and 0290), which in turn takes nine codes
 * verbatim from CrossEngin's `RETENTION_OBLIGATIONS` in
 * `packages/tenant-lifecycle/src/gdpr-deletion.ts`. The spellings are deliberate: a CRM
 * obligation the ERP's enum can express uses the ERP's word for it, so a deletion recorded on
 * both sides of the boundary reads as one record rather than two dialects.
 *
 * Three copies of this list now exist — here, in the SQL function, and in the ERP. The first
 * two are checked against each other by a contract test; the third by
 * `scripts/verify-live-erp.sh`, which greps the ERP's own source, because a vocabulary copied
 * by hand is a vocabulary that drifts and the whole value of matching spellings is lost the
 * first time one side renames a code.
 */

/** Taken from the ERP, spelled as the ERP spells them. Changing one of these is a bug. */
export const ERP_RETENTION_OBLIGATIONS = [
  "tax_records_7y",
  "medical_records_10y",
  "audit_logs_3y",
  "financial_transactions_7y",
  "anti_money_laundering_5y",
  // The ERP's per-jurisdiction e-invoice retention (its ADR-0538, ADR-0545), added by 0212 after
  // the service-token gate's re-run found the two vocabularies apart (docs/ADR-0021 §9).
  "ksa_vat_einvoices_6y",
  "uae_tax_records_5y",
  "egy_tax_records_5y",
  // The ERP's code for keeping an individual case safety report for as long as the marketing
  // authorisation lasts and after it (its ADR-0615), which no fixed number of years states. Added
  // by 0290 when the live gate found the two vocabularies apart again (docs/ADR-0029 §6).
  "pharmacovigilance_records",
  "none",
] as const;

/**
 * This CRM's own, for obligations the ERP has no word for.
 *
 * `drug_sample_custody` carries no period, as the ERP's `pharmacovigilance_records` does not
 * either, and that is the honest shape: how long a pharma company must keep drug-sample custody records differs by
 * jurisdiction, so a number in the code name would make every deployment outside that
 * jurisdiction either wrong or forced to misuse the code. The period lives in the register
 * row's `obligation_note`, where the deployment's actual rule can be named.
 *
 * `deletion_evidence` is not a statutory retention at all: it is the receipt. Destroying the
 * proof that a deletion happened defeats the deletion.
 */
export const CRM_RETENTION_OBLIGATIONS = ["drug_sample_custody", "deletion_evidence"] as const;

export const RETENTION_OBLIGATIONS = [
  ...ERP_RETENTION_OBLIGATIONS,
  ...CRM_RETENTION_OBLIGATIONS,
] as const;
export type RetentionObligation = (typeof RETENTION_OBLIGATIONS)[number];

/**
 * `none` is in the vocabulary only so the two lists match code for code. It is never a basis
 * for keeping anything — `erase` already means "no obligation" — and the register's
 * `data_disposition_retain_has_basis` CHECK refuses it on a retain row.
 */
export const NOT_A_BASIS: readonly RetentionObligation[] = ["none"];

export function isRetentionObligation(value: string): value is RetentionObligation {
  return (RETENTION_OBLIGATIONS as readonly string[]).includes(value);
}

/** What the register can say about a table. See 0051 on why `undecided` is first-class. */
export const DISPOSITIONS = ["erase", "retain", "undecided"] as const;
export type Disposition = (typeof DISPOSITIONS)[number];
