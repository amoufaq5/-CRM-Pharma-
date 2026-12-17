import type { PoolClient } from "pg";

/**
 * The reference the ERP keeps for whoever a sample was handed to (0105, docs/ADR-0009).
 *
 * The ERP's `sample_disbursement` requires a `recipient_reference` and stores it beside the
 * movement for as long as it keeps stock history. Three things it could carry, and why each but
 * the last is refused:
 *
 *   - the recipient's NAME: readable by anyone who can list stock movements, kept by a system that
 *     has no reason to know who a prescriber is, and outside the CRM's erasure. Refused.
 *   - the ERP Contact id: stable, but the ERP can resolve it to a person on its own, so the
 *     movement history would identify prescribers to every ERP reader. Refused.
 *   - a random id the CRM mints once per professional, sent as `crm:hcp:<id>`. Stable, so the ERP
 *     can say how much one recipient was given; opaque, so only the CRM can say who it is; and
 *     severable, because deleting the row here makes every ERP movement naming it unresolvable
 *     without touching the ERP. Chosen.
 *
 * A professional is keyed by the ERP Contact when the hand-over named one, and otherwise by the
 * account and the name the rep recorded, trimmed and lower-cased: two doctors at one hospital are
 * two recipients, and one doctor spelled with different capitals is one.
 */
export const HCP_REFERENCE_PREFIX = "crm:hcp:";

export function hcpReferenceText(id: string): string {
  return `${HCP_REFERENCE_PREFIX}${id}`;
}

export async function hcpReferenceFor(
  tx: PoolClient,
  tenantId: string,
  input: { readonly erpAccountId: string; readonly erpContactId: string | null; readonly recipientName: string | null },
): Promise<string> {
  const contact = input.erpContactId;
  const key = contact === null ? (input.recipientName ?? "").trim().toLowerCase().slice(0, 200) : null;
  if (contact === null && (key === null || key.length === 0)) {
    throw new Error("a disbursement names neither an ERP contact nor a recipient");
  }
  // Insert first and read second: the partial unique indexes are the arbiter, so two hand-overs to
  // one new professional at the same moment get one reference.
  if (contact !== null) {
    await tx.query(
      `INSERT INTO crm.hcp_reference (tenant_id, erp_account_id, erp_contact_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, erp_contact_id) WHERE erp_contact_id IS NOT NULL DO NOTHING`,
      [tenantId, input.erpAccountId, contact],
    );
    const { rows } = await tx.query<{ id: string }>(
      "SELECT id FROM crm.hcp_reference WHERE erp_contact_id = $1",
      [contact],
    );
    return hcpReferenceText(rows[0]!.id);
  }
  await tx.query(
    `INSERT INTO crm.hcp_reference (tenant_id, erp_account_id, recipient_key)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, erp_account_id, recipient_key) WHERE recipient_key IS NOT NULL DO NOTHING`,
    [tenantId, input.erpAccountId, key],
  );
  const { rows } = await tx.query<{ id: string }>(
    "SELECT id FROM crm.hcp_reference WHERE erp_account_id = $1 AND recipient_key = $2",
    [input.erpAccountId, key],
  );
  return hcpReferenceText(rows[0]!.id);
}
