import { z } from "zod";

/**
 * The ERP's `GET /v1/meta/schema` payload, mirrored from
 * `operate-runtime/src/ui-schema.ts`.
 *
 * This is the ACL's source of truth for slugs, filterable/sortable field sets
 * and field types. Nothing in this repo hand-writes a resource path or assumes a
 * field is filterable. The ERP's pluraliser has changed under us once already
 * (it appended a literal `s` until its ADR-0546, so `/v1/opportunitys` became
 * `/v1/opportunities` and the old spelling a deprecated alias), and a filter on a
 * field the ERP does not serve was silently dropped rather than rejected (report
 * R13; refused `400 filter_not_served` since its ADR-0359). Deriving from the
 * served schema is the only way to be sure.
 *
 * `.passthrough()` throughout: the ERP adds fields to this payload as it grows,
 * and an unknown key must never fail a read.
 */
export const UiFieldSchemaSchema = z
  .object({
    name: z.string(),
    label: z.string(),
    input: z.enum([
      "text",
      "textarea",
      "email",
      "number",
      "boolean",
      "date",
      "datetime",
      "select",
      "reference",
      // A stored file's id (the ERP's ADR-0487). `Expense.receipt` became one; the CRM never
      // sends it (packages/expense/src/posting.ts omits it), and a record written before the
      // ERP had file storage may hold any JSON value there.
      "file",
    ]),
    required: z.boolean(),
    enumValues: z.array(z.string()).optional(),
    referenceTarget: z.string().optional(),
    classification: z.string().optional(),
    unique: z.boolean().optional(),
    readOnly: z.boolean().optional(),
    defaulted: z.boolean().optional(),
  })
  .passthrough();
export type UiFieldSchema = z.infer<typeof UiFieldSchemaSchema>;

export const UiTransitionSchemaSchema = z
  .object({
    name: z.string(),
    label: z.string(),
    operationId: z.string(),
    stateField: z.string(),
    from: z.array(z.string()),
    to: z.string(),
    roles: z.array(z.string()),
  })
  .passthrough();
export type UiTransitionSchema = z.infer<typeof UiTransitionSchemaSchema>;

export const UiEntitySchemaSchema = z
  .object({
    name: z.string(),
    slug: z.string(),
    /**
     * The spelling the ERP served this collection at before its ADR-0546 (the name plus a literal
     * `s`), still served as a deprecated alias with a `Deprecation` header. Present only where it
     * differs from `slug`. The CRM never requests it; it is here so that can be asserted.
     */
    legacySlug: z.string().optional(),
    label: z.string(),
    singular: z.string(),
    module: z.string(),
    access: z
      .object({
        list: z.array(z.string()),
        read: z.array(z.string()),
        create: z.array(z.string()),
        update: z.array(z.string()),
        delete: z.array(z.string()),
      })
      .passthrough(),
    fields: z.array(UiFieldSchemaSchema),
    listColumns: z.array(z.string()),
    sortableFields: z.array(z.string()),
    filterableFields: z.array(z.string()),
    searchableFields: z.array(z.string()),
    stateField: z.string().nullable(),
    transitions: z.array(UiTransitionSchemaSchema),
  })
  .passthrough();
export type UiEntitySchema = z.infer<typeof UiEntitySchemaSchema>;

export const UiSchemaSchema = z
  .object({
    entities: z.array(UiEntitySchemaSchema),
    roles: z.array(z.object({ name: z.string(), label: z.string() }).passthrough()),
    generatedAt: z.string(),
  })
  .passthrough();
export type UiSchema = z.infer<typeof UiSchemaSchema>;

export class UnknownEntityError extends Error {
  constructor(entity: string, tenantId: string) {
    super(
      `entity ${JSON.stringify(entity)} is not served to tenant ${tenantId}. ` +
        `With per-tenant manifests enabled, a tenant on a custom manifest has a ` +
        `different entity set from the boot pack — this is a supported state, not a bug.`,
    );
    this.name = "UnknownEntityError";
  }
}

export class UnsupportedFilterError extends Error {
  constructor(
    readonly entity: string,
    readonly field: string,
    readonly reason: string,
  ) {
    super(`cannot filter ${entity}.${field}: ${reason}`);
    this.name = "UnsupportedFilterError";
  }
}

/**
 * One tenant's served schema, indexed for lookup.
 *
 * Per tenant, not per deployment: `--per-tenant-manifests` is enabled (ADR-0001
 * Q11), so a tenant on a custom manifest has a different entity set, and a single
 * global cache would be wrong for it.
 */
export class TenantSchema {
  private readonly byName: ReadonlyMap<string, UiEntitySchema>;

  constructor(
    readonly tenantId: string,
    readonly schema: UiSchema,
    readonly fetchedAt: number,
  ) {
    this.byName = new Map(schema.entities.map((e) => [e.name, e]));
  }

  has(entity: string): boolean {
    return this.byName.has(entity);
  }

  entity(entity: string): UiEntitySchema {
    const found = this.byName.get(entity);
    if (found === undefined) throw new UnknownEntityError(entity, this.tenantId);
    return found;
  }

  /** The resource slug as the SERVER derives it — never guessed from the entity name. */
  slugFor(entity: string): string {
    return this.entity(entity).slug;
  }

  field(entity: string, field: string): UiFieldSchema | undefined {
    return this.entity(entity).fields.find((f) => f.name === field);
  }

  /**
   * Refuses a filter the ERP would silently mishandle, rather than sending it and trusting the
   * result: a field outside the server's `filterableFields`. An older ERP ignored such a param,
   * so the query came back WIDER than asked for; the ERP now answers `400 filter_not_served`
   * (its ADR-0359), and refusing here still saves the round trip and names the field.
   *
   * A RANGE OPERATOR ON A NUMBER IS ALLOWED, and that is a change (docs/ADR-0024). Until it the
   * ACL refused `gt`/`gte`/`lt`/`lte` on any `number` field, because the deployed `--store pg`
   * compared `document ->> 'field'` as text, so `?total[gte]=1000` returned 999 and 20 (report
   * R19). Since the ERP's ADR-0333 every `integer` and `decimal` field is filtered through a
   * guarded numeric cast on both stores, so the comparison is numeric; the live gate measures it
   * (`?list_price[gte]=1000` returns exactly the rows at or above 1000) rather than this comment
   * asserting it. Against an ERP older than that ADR a numeric range or sort is textual again:
   * the CRM supports the ERP its committed baseline was captured from, and nothing checks a
   * running tenant's ERP version at request time.
   *
   * The VALUE is checked for a number field (every operator but `contains`), because the
   * guarded cast is what makes the comparison numeric and the ERP does not refuse a value it
   * cannot compare: it replaces the predicate with a constant (`operate-runtime-pg`'s
   * `list-sql.ts`), so `?total[gt]=n/a` matches no row and `?total[ne]=n/a` matches EVERY row —
   * the second widens the result in exactly the direction this guard exists to stop.
   */
  assertFilterable(entity: string, field: string, op: string, value?: unknown): void {
    const ent = this.entity(entity);
    if (!ent.filterableFields.includes(field)) {
      throw new UnsupportedFilterError(
        entity,
        field,
        `not in the server's filterableFields (the ERP would refuse it, or an older one ignore it and widen the result set). ` +
          `Filterable: ${ent.filterableFields.join(", ") || "(none)"}`,
      );
    }
    const f = ent.fields.find((x) => x.name === field);
    if (f?.input === "number" && value !== undefined && op !== "contains") {
      const values = Array.isArray(value) ? value : [value];
      const bad = values.find((v) => !isPlainNumber(v));
      if (bad !== undefined) {
        throw new UnsupportedFilterError(
          entity,
          field,
          `${JSON.stringify(bad)} is not a plain decimal number, so the ERP's numeric comparison has nothing to compare it with`,
        );
      }
    }
  }

  /**
   * Refuses a sort the ERP would silently ignore: a field outside `sortableFields` falls back to
   * the view's default order without saying so, and the keyset cursor then pages that order.
   * A numeric field is sortable since the ERP's ADR-0333 (it orders through the same guarded
   * cast as the filter, NULLS LAST, with the cursor built from the same rule), so it is no
   * longer refused here (docs/ADR-0024).
   */
  assertSortable(entity: string, field: string): void {
    const ent = this.entity(entity);
    if (!ent.sortableFields.includes(field)) {
      throw new UnsupportedFilterError(
        entity,
        field,
        `not in the server's sortableFields (the ERP would silently fall back to the view's default sort). ` +
          `Sortable: ${ent.sortableFields.join(", ") || "(none)"}`,
      );
    }
  }
}

/**
 * A value the ERP's guarded numeric cast reads as a figure: an optional sign, digits, an optional
 * fraction. Narrower than JavaScript's `Number()`, which also accepts `1e3`, ` 7 `, `0x10` and
 * `Infinity`; a JavaScript number is accepted when it is finite and its string form is plain.
 */
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;
function isPlainNumber(v: unknown): boolean {
  if (typeof v === "number") return Number.isFinite(v) && PLAIN_NUMBER.test(String(v));
  if (typeof v === "bigint") return true;
  return typeof v === "string" && PLAIN_NUMBER.test(v);
}
