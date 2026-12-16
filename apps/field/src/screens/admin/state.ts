import { ConfigProposalList } from "@crm/client";

import { idle, readInto, type Remote } from "../../app/remote.js";
import { render } from "../../shell/render.js";
import {
  Directory,
  FourEyesRuleList,
  ReceiptReport,
  ReferenceReport,
  RoleGrantList,
  RoleHolderList,
} from "./wire.js";
import type { z } from "zod";

/**
 * The administration area's own state: one `Remote` per read, kept here and nowhere else
 * (the contributor guide's rule). The directory is shared with the notification-administration
 * area, which stops emailing a rep from the same list a role is granted from.
 */
export const admin: {
  grants: Remote<RoleGrantList>;
  includeEnded: boolean;
  administrators: Remote<RoleHolderList>;
  rules: Remote<FourEyesRuleList>;
  pending: Remote<z.infer<typeof ConfigProposalList>>;
  directory: Remote<Directory>;
  references: Remote<ReferenceReport>;
  receipts: Remote<ReceiptReport>;
} = {
  grants: idle(),
  includeEnded: false,
  administrators: idle(),
  rules: idle(),
  pending: idle(),
  directory: idle(),
  references: idle(),
  receipts: idle(),
};

export async function loadRoles(opts: { readonly canManage: boolean; readonly canSeeProposals: boolean }): Promise<void> {
  const grantsPath = admin.includeEnded ? "/v1/admin/roles?includeEnded=true" : "/v1/admin/roles";
  // Independent reads, so in parallel; each lands in its own remote and the screen draws
  // whatever has arrived.
  await Promise.all([
    readInto(grantsPath, RoleGrantList, admin.grants, (n) => (admin.grants = n)),
    readInto("/v1/admin/roles/administrators", RoleHolderList, admin.administrators, (n) => (admin.administrators = n)),
    readInto("/v1/four-eyes-rules", FourEyesRuleList, admin.rules, (n) => (admin.rules = n)),
    ...(opts.canSeeProposals
      ? [readInto("/v1/admin/four-eyes?pending=true", ConfigProposalList, admin.pending, (n) => (admin.pending = n))]
      : []),
    ...(opts.canManage ? [loadDirectoryQuietly()] : []),
  ]);
  render();
}

async function loadDirectoryQuietly(): Promise<void> {
  await readInto("/v1/admin/reps", Directory, admin.directory, (n) => (admin.directory = n));
}

export async function loadDirectory(): Promise<void> {
  await loadDirectoryQuietly();
  render();
}

export async function loadIntegrity(): Promise<void> {
  await Promise.all([
    readInto("/v1/admin/integrity/references", ReferenceReport, admin.references, (n) => (admin.references = n)),
    readInto("/v1/admin/integrity/receipts", ReceiptReport, admin.receipts, (n) => (admin.receipts = n)),
  ]);
  render();
}

/** Test seam. */
export function resetAdminForTest(): void {
  admin.grants = idle();
  admin.includeEnded = false;
  admin.administrators = idle();
  admin.rules = idle();
  admin.pending = idle();
  admin.directory = idle();
  admin.references = idle();
  admin.receipts = idle();
}
