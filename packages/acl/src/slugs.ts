import { ERP_ENTITY_META } from "./generated/erp.js";

/**
 * The collection path segment an ERP entity is served at, READ FROM THE CAPTURED SCHEMA — never
 * derived from the name (docs/ADR-0024).
 *
 * This used to be a second pluraliser: kebab-case plus a literal `"s"`, reproducing the ERP's own
 * naive rule mistakes included (`Opportunity` → `opportunitys`). The ERP fixed its rule (its
 * ADR-0546 and ADR-0560: `currencies`, `journal-entries`, `opportunities`, `bills-of-materials`,
 * `activities`, and a table of irregular plurals) and kept every old spelling as a deprecated
 * alias, so the copy here started producing paths the ERP serves only under a `Deprecation`
 * header. A pluraliser here is a second opinion about the ERP's route table, and it went stale the
 * moment the first one changed. The slug is a fact the ERP publishes in `/v1/meta/schema`, so it
 * is read: from `ERP_ENTITY_META`, which codegen emits from `schema/baseline.json`, the capture
 * `pnpm erp:codegen:check` gates against the live ERP.
 *
 * Prefer `TenantSchema.slugFor()`, which reads the tenant's OWN served schema; every request the
 * client makes goes through it. This is for code that has no tenant schema in hand (the live gate,
 * a test). An entity the baseline does not hold is REFUSED rather than guessed: a tenant on a custom
 * manifest is served entities the boot pack does not have, and the only honest slug for one of
 * those is the one its own schema names.
 */
export function resourceSlug(entityName: string): string {
  const meta = (ERP_ENTITY_META as Readonly<Record<string, { readonly slug: string }>>)[entityName];
  if (meta === undefined || !Object.prototype.hasOwnProperty.call(ERP_ENTITY_META, entityName)) {
    throw new Error(
      `entity ${JSON.stringify(entityName)} is not in the captured ERP schema (packages/acl/schema/baseline.json); ` +
        `read its slug from the tenant's served schema (TenantSchema.slugFor) rather than guessing one`,
    );
  }
  return meta.slug;
}

/** `Product` → `product`, `SalesOrder` → `salesOrder`. */
export function entityCamel(entityName: string): string {
  return entityName.length === 0 ? entityName : entityName[0]!.toLowerCase() + entityName.slice(1);
}

/** A gateway operationId: `salesOrder.list`, `invoice.mark_paid`. */
export function operationId(entityName: string, action: string): string {
  return `${entityCamel(entityName)}.${action}`;
}
