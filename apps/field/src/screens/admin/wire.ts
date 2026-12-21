import { Uuid } from "@crm/client";
import { z } from "zod";

/**
 * What the administration screens read. Beside the area rather than in `@crm/client`: nothing
 * here is queued, every read is made at a desk with a network, and each is validated so a
 * captive portal's 200 cannot read as "nobody holds a role".
 *
 * `.passthrough()` throughout, for the reason `@crm/client` gives: a newer server adding a field
 * must not make an older app refuse the whole answer.
 */

export const ROLE_NAMES = ["administrator", "compliance", "sales_operations", "marketing"] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

/** A row of `GET /v1/admin/roles`: one dated grant, both parties named. */
export const RoleGrant = z
  .object({
    id: Uuid,
    rep_profile_id: Uuid,
    rep_display_name: z.string(),
    role: z.string(),
    valid_from: z.string(),
    valid_to: z.string().nullable(),
    granted_by_name: z.string(),
    granted_at: z.string(),
    grant_reason: z.string().nullable(),
    revoked_by_name: z.string().nullable(),
    revoked_at: z.string().nullable(),
    revoke_reason: z.string().nullable(),
    in_force: z.boolean(),
  })
  .passthrough();
export type RoleGrant = z.infer<typeof RoleGrant>;
export const RoleGrantList = z.object({ data: z.array(RoleGrant) });
export type RoleGrantList = z.infer<typeof RoleGrantList>;

/** A row of `GET /v1/admin/roles/administrators`. */
export const RoleHolder = z
  .object({
    rep_profile_id: Uuid,
    display_name: z.string(),
    employee_number: z.string(),
    valid_from: z.string(),
  })
  .passthrough();
export type RoleHolder = z.infer<typeof RoleHolder>;
export const RoleHolderList = z.object({ data: z.array(RoleHolder) });
export type RoleHolderList = z.infer<typeof RoleHolderList>;

/** A row of `GET /v1/four-eyes-rules`: the database's own register of what takes two people. */
export const FourEyesRule = z
  .object({
    table_name: z.string(),
    column_name: z.string(),
    direction: z.string(),
    role: z.string(),
    note: z.string(),
  })
  .passthrough();
export type FourEyesRule = z.infer<typeof FourEyesRule>;
export const FourEyesRuleList = z.object({ data: z.array(FourEyesRule) });
export type FourEyesRuleList = z.infer<typeof FourEyesRuleList>;

/** A row of `GET /v1/admin/reps`: one rep, today's roles, and where they are emailed. */
export const DirectoryEntry = z
  .object({
    rep_profile_id: Uuid,
    display_name: z.string(),
    employee_number: z.string(),
    status: z.string(),
    roles: z.array(z.string()),
    notify_address: z.string().nullable(),
    notify_address_updated_at: z.string().nullable(),
  })
  .passthrough();
export type DirectoryEntry = z.infer<typeof DirectoryEntry>;
export const Directory = z.object({ data: z.array(DirectoryEntry) });
export type Directory = z.infer<typeof Directory>;

/** The table `crm.rep_role` is spelled as in `crm.four_eyes_rule` and `crm.config_proposal`. */
export const ROLE_TABLE = "rep_role";

/** `GET /v1/admin/integrity/references`. */
export const ReferentialFinding = z
  .object({
    id: z.string(),
    ran_at: z.string(),
    source_table: z.string(),
    source_column: z.string(),
    erp_entity: z.string(),
    checked_count: z.string(),
    orphan_count: z.string(),
    verdict: z.string(),
    snapshot_table: z.string().nullable(),
    snapshot_age_seconds: z.string().nullable(),
  })
  .passthrough();
export type ReferentialFinding = z.infer<typeof ReferentialFinding>;
export const UnmirroredReference = z
  .object({ source_table: z.string(), source_column: z.string(), erp_entity: z.string(), question: z.string() })
  .passthrough();
export type UnmirroredReference = z.infer<typeof UnmirroredReference>;
export const ReferenceReport = z.object({
  findings: z.array(ReferentialFinding),
  unmirrored: z.array(UnmirroredReference),
});
export type ReferenceReport = z.infer<typeof ReferenceReport>;

/** `GET /v1/admin/integrity/receipts`. `latest` is null before the first sweep — a real answer. */
export const ReceiptReport = z.object({
  latest: z
    .object({
      id: z.string(),
      ran_at: z.string(),
      verdict: z.string(),
      receipts_checked: z.number().int(),
      receipts_failed: z.number().int(),
      tenants_checked: z.number().int(),
    })
    .passthrough()
    .nullable(),
  selfTest: z.record(z.string()),
});
export type ReceiptReport = z.infer<typeof ReceiptReport>;
