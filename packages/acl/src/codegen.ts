import { createHash } from "node:crypto";
import type { UiEntitySchema, UiFieldSchema, UiSchema } from "./ui-schema.js";

export interface CodegenResult {
  /** The generated TypeScript module. */
  readonly source: string;
  /** Content hash of the SCHEMA the types came from — the drift signal. */
  readonly schemaSha256: string;
  readonly entityCount: number;
}

/**
 * The TS type for one served field.
 *
 * Everything the ERP stores in the JSONB document comes back as whatever
 * `JSON.parse` produced, and the store does no coercion on read — so a
 * `NUMERIC` written as a string stays a string. Numeric fields are therefore
 * typed `string | number`, which is honest rather than convenient: pretending
 * they are `number` would hide the very coercion bug that makes ERP numeric
 * filters wrong (report R19) and push it into application code.
 */
function tsType(field: UiFieldSchema): string {
  if (field.enumValues !== undefined && field.enumValues.length > 0) {
    return field.enumValues.map((v) => JSON.stringify(v)).join(" | ");
  }
  switch (field.input) {
    case "boolean":
      return "boolean";
    case "number":
      return "string | number";
    case "reference":
      return "string";
    case "file":
      // A stored file's id since the ERP's ADR-0487 — and whatever JSON a record written before the
      // ERP had file storage holds there, which the ERP's own description says it may.
      return "unknown";
    default:
      return "string";
  }
}

function comment(field: UiFieldSchema): string {
  const notes: string[] = [];
  if (field.classification !== undefined) notes.push(`classification: ${field.classification}`);
  if (field.readOnly === true) notes.push("server-generated (sequence)");
  if (field.defaulted === true) notes.push("server-defaulted on create");
  if (field.referenceTarget !== undefined) notes.push(`-> ${field.referenceTarget}`);
  if (field.unique === true) notes.push("unique");
  return notes.length > 0 ? ` // ${notes.join("; ")}` : "";
}

function entityInterface(entity: UiEntitySchema): string {
  const fields = entity.fields
    .map((f) => `  readonly ${f.name}${f.required ? "" : "?"}: ${tsType(f)};${comment(f)}`)
    .join("\n");
  return [
    `/** ${entity.singular} — ${entity.module}. Served at \`/v1/${entity.slug}\`. */`,
    `export interface ${entity.name} {`,
    "  readonly id: string;",
    fields,
    "}",
  ].join("\n");
}

function literalUnion(values: readonly string[]): string {
  return values.length === 0 ? "never" : values.map((v) => JSON.stringify(v)).join(" | ");
}

/**
 * Generates typed bindings from a tenant's served `/v1/meta/schema`.
 *
 * Generated, never hand-written, because ERP behaviours punish guessing: the
 * collection slugs moved once already (a literal `s` until the ERP's ADR-0546,
 * the old spelling now a deprecated alias), and a non-sortable sort falls back to
 * the view default without complaint, which fails quietly.
 *
 * The emitted `ERP_ENTITY_META` carries the server's own filterable, sortable
 * and searchable sets so a compile-time mistake is possible at all — and
 * `SCHEMA_SHA256` lets CI fail when the served schema moves underneath us.
 */
export function generateTypes(schema: UiSchema, opts: { source?: string } = {}): CodegenResult {
  const entities = [...schema.entities].sort((a, b) => a.name.localeCompare(b.name));

  // Hash the SHAPE, not the payload: `generatedAt` changes on every request and
  // would make every run look like drift.
  const canonical = JSON.stringify(
    entities.map((e) => ({
      name: e.name,
      slug: e.slug,
      legacySlug: e.legacySlug ?? null,
      stateField: e.stateField,
      fields: e.fields.map((f) => ({
        name: f.name,
        input: f.input,
        required: f.required,
        enumValues: f.enumValues ?? null,
        referenceTarget: f.referenceTarget ?? null,
      })),
      filterableFields: [...e.filterableFields].sort(),
      sortableFields: [...e.sortableFields].sort(),
      searchableFields: [...e.searchableFields].sort(),
      transitions: e.transitions.map((t) => ({ name: t.name, from: [...t.from].sort(), to: t.to })),
    })),
  );
  const schemaSha256 = createHash("sha256").update(canonical, "utf8").digest("hex");

  // The provenance line deliberately does NOT name where the schema came from.
  //
  // It used to interpolate `opts.source`, which is a live URL on `erp:codegen` and
  // `schema/baseline.json` on `erp:codegen:baseline` — so a live refresh and the drift
  // gate produced different BYTES for an identical schema, and `--check` reported DRIFT
  // while printing two identical SCHEMA_SHA256 values. The input's identity is the hash,
  // which is already here; which machine last ran the generator is not a fact about the
  // types and belongs in the commit, not in the file.
  const header = [
    "// GENERATED FILE — DO NOT EDIT.",
    "//",
    "// Produced by @crm/acl codegen from GET /v1/meta/schema.",
    "// Regenerate with: pnpm erp:codegen && pnpm erp:codegen:baseline",
    "//",
    "// Hand-writing any of this is a bug waiting to happen. The ERP's collection slugs",
    "// moved once already (Opportunity was served as opportunitys until the ERP's ADR-0546 and",
    "// is /v1/opportunities now, the old spelling a deprecated alias), and a non-sortable",
    "// sort quietly falls back to the view's default.",
    "",
    `export const SCHEMA_SHA256 = ${JSON.stringify(schemaSha256)};`,
    "",
  ].join("\n");

  const interfaces = entities.map(entityInterface).join("\n\n");

  const meta = [
    "/** The server's own answer for each entity — slugs, and what may be filtered or sorted. */",
    "export const ERP_ENTITY_META = {",
    ...entities.map((e) =>
      [
        `  ${e.name}: {`,
        `    slug: ${JSON.stringify(e.slug)},`,
        `    legacySlug: ${JSON.stringify(e.legacySlug ?? null)}, // deprecated alias; never requested`,
        `    stateField: ${JSON.stringify(e.stateField)},`,
        `    filterable: [${e.filterableFields.map((f) => JSON.stringify(f)).join(", ")}] as const,`,
        `    sortable: [${e.sortableFields.map((f) => JSON.stringify(f)).join(", ")}] as const,`,
        `    searchable: [${e.searchableFields.map((f) => JSON.stringify(f)).join(", ")}] as const,`,
        `    transitions: [${e.transitions.map((t) => JSON.stringify(t.name)).join(", ")}] as const,`,
        `    numericFields: [${e.fields
          .filter((f) => f.input === "number")
          .map((f) => JSON.stringify(f.name))
          .join(", ")}] as const, // compared and sorted as numbers since the ERP's ADR-0333`,
        "  },",
      ].join("\n"),
    ),
    "} as const;",
    "",
    "export type ErpEntityName = keyof typeof ERP_ENTITY_META;",
    "",
    `export const ERP_ENTITY_NAMES = [${entities.map((e) => JSON.stringify(e.name)).join(", ")}] as const;`,
    "",
    "/** Entities carrying a lifecycle, and the transitions each accepts. */",
    "export type ErpTransition = {",
    ...entities
      .filter((e) => e.transitions.length > 0)
      .map((e) => `  readonly ${e.name}: ${literalUnion(e.transitions.map((t) => t.name))};`),
    "};",
  ].join("\n");

  return {
    source: `${header}\n${interfaces}\n\n${meta}\n`,
    schemaSha256,
    entityCount: entities.length,
  };
}
