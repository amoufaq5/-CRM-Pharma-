import {
  CoercionError,
  coerceBoolean,
  coerceCountry,
  coerceDate,
  coerceDecimal,
  coerceRecordId,
  coerceRequiredRecordId,
  coerceRequiredText,
  coerceText,
  coerceTimestamp,
} from "./coerce.js";

export type SnapshotName = "product" | "rep" | "account" | "warehouse" | "contact" | "currency" | "exchange_rate";

/**
 * One snapshot's contract: which ERP entity feeds it, which table it fills, and
 * how an ERP record becomes a typed row.
 *
 * `project` is written by hand per snapshot rather than derived from
 * `/v1/meta/schema`. That is deliberate. Deriving it would silently absorb an
 * ERP field rename as "the column is now always null", whereas a hand-written
 * projection fails at the coercion that no longer finds its field. The generated
 * types (`@crm/acl` codegen) and the schema drift gate cover the other half:
 * they make a rename visible at build time.
 */
export interface SnapshotProjection {
  readonly name: SnapshotName;
  readonly entity: string;
  readonly table: string;
  /** The snapshot's own key column holding the ERP record id. */
  readonly idColumn: string;
  readonly columns: readonly string[];
  project(record: Readonly<Record<string, unknown>>): Record<string, unknown>;
}

export const PRODUCT_PROJECTION: SnapshotProjection = {
  name: "product",
  entity: "Item",
  table: "crm.product_snapshot",
  idColumn: "erp_item_id",
  columns: [
    "erp_item_id",
    "sku",
    "name",
    "item_type",
    "unit_of_measure",
    "category",
    "barcode",
    "list_price",
    "standard_cost",
    "currency",
    "reorder_point",
    "status",
    "tracking",
    "expiry_tracked",
    "erp_updated_at",
  ],
  project(r) {
    return {
      erp_item_id: coerceRequiredRecordId("id", r["id"]),
      sku: coerceRequiredText("sku", r["sku"]),
      name: coerceRequiredText("name", r["name"]),
      item_type: coerceText("item_type", r["item_type"]),
      unit_of_measure: coerceText("unit_of_measure", r["unit_of_measure"]),
      category: coerceText("category", r["category"]),
      barcode: coerceText("barcode", r["barcode"]),
      // The whole reason these tables exist: typed, exact, and filterable.
      list_price: coerceDecimal("list_price", r["list_price"]),
      standard_cost: coerceDecimal("standard_cost", r["standard_cost"]),
      currency: coerceText("currency", r["currency"]),
      reorder_point: coerceDecimal("reorder_point", r["reorder_point"]),
      status: coerceText("status", r["status"]),
      // 0105 (ADR-0009): what the ERP records about each unit of this item — `none`, `lot` or
      // `serial` — and whether an expiry date is required. Text and not a CHECK, because the
      // ERP's vocabulary is the ERP's: an item synced before the ERP declared the fields reads
      // back null, which the custody code treats as "not known" and never as `none`.
      tracking: coerceText("tracking", r["tracking"]),
      expiry_tracked: coerceBoolean("expiry_tracked", r["expiry_tracked"]),
      erp_updated_at: coerceTimestamp("updated_at", r["updated_at"]),
    };
  },
};

export const REP_PROJECTION: SnapshotProjection = {
  name: "rep",
  entity: "Employee",
  table: "crm.rep_snapshot",
  idColumn: "erp_employee_id",
  columns: [
    "erp_employee_id",
    "employee_number",
    "given_name",
    "family_name",
    "work_email",
    "department_id",
    "manager_id",
    "position_id",
    "status",
    "employment_type",
    "hire_date",
    "erp_updated_at",
  ],
  project(r) {
    return {
      erp_employee_id: coerceRequiredRecordId("id", r["id"]),
      employee_number: coerceRequiredText("employee_number", r["employee_number"]),
      given_name: coerceText("given_name", r["given_name"]),
      family_name: coerceText("family_name", r["family_name"]),
      // PII. Mirrored because the rep roster and the login mapping need it, and
      // for no other purpose. Nothing here carries national_id, date_of_birth or
      // annual_salary: the ERP classifies those pii/commercial_sensitive, the
      // CRM has no use for them, and a field not copied cannot leak.
      work_email: coerceText("work_email", r["work_email"]),
      department_id: coerceRecordId("department_id", r["department_id"]),
      manager_id: coerceRecordId("manager_id", r["manager_id"]),
      position_id: coerceRecordId("position_id", r["position_id"]),
      status: coerceText("status", r["status"]),
      employment_type: coerceText("employment_type", r["employment_type"]),
      hire_date: coerceDate("hire_date", r["hire_date"]),
      erp_updated_at: coerceTimestamp("updated_at", r["updated_at"]),
    };
  },
};

export const ACCOUNT_PROJECTION: SnapshotProjection = {
  name: "account",
  entity: "Account",
  table: "crm.account_snapshot",
  idColumn: "erp_account_id",
  columns: [
    "erp_account_id",
    "name",
    "legal_name",
    "status",
    "industry",
    "billing_email",
    "country",
    "erp_updated_at",
  ],
  project(r) {
    return {
      erp_account_id: coerceRequiredRecordId("id", r["id"]),
      name: coerceRequiredText("name", r["name"]),
      legal_name: coerceText("legal_name", r["legal_name"]),
      status: coerceText("status", r["status"]),
      industry: coerceText("industry", r["industry"]),
      billing_email: coerceText("billing_email", r["billing_email"]),
      country: coerceCountry("country", r["country"]),
      erp_updated_at: coerceTimestamp("updated_at", r["updated_at"]),
    };
  },
};

/**
 * The ERP's warehouses.
 *
 * The one snapshot that is not read to SHOW a number but to VALIDATE one: a receipt and a
 * return both name a warehouse, and until this table existed any id matching
 * `crm.erp_record_id`'s shape was accepted and failed hours later from inside the relay
 * queue (0058). It is also what makes material received from a colleague returnable at
 * all — before it, the device could only name the depot a lot was received from, and a lot
 * that arrived by transfer has no such receipt.
 *
 * `status` is projected rather than filtered here on purpose: the snapshot mirrors what the
 * ERP says, and WHICH statuses may receive a return is the writer's rule, not the
 * mirror's. A sweep that dropped the inactive rows would also make a movement's historical
 * destination unnameable.
 */
export const WAREHOUSE_PROJECTION: SnapshotProjection = {
  name: "warehouse",
  entity: "Warehouse",
  table: "crm.warehouse_snapshot",
  idColumn: "erp_warehouse_id",
  columns: [
    "erp_warehouse_id",
    "code",
    "name",
    "warehouse_type",
    "address_line1",
    "city",
    "country",
    "status",
    "custodian_employee_id",
    "erp_updated_at",
  ],
  project(r) {
    return {
      erp_warehouse_id: coerceRequiredRecordId("id", r["id"]),
      // Both required at the ERP, and both load-bearing on a picker: a rep knows a depot
      // by its code. Required here too, so a rename that empties either is a rejected
      // record rather than a blank row in a list of destinations.
      code: coerceRequiredText("code", r["code"]),
      name: coerceRequiredText("name", r["name"]),
      warehouse_type: coerceText("warehouse_type", r["warehouse_type"]),
      // Enough to tell two depots in the same city apart on a phone, and nothing more:
      // the ERP's address is not the CRM's business and a field not copied cannot drift.
      address_line1: coerceText("address_line1", r["address_line1"]),
      city: coerceText("city", r["city"]),
      country: coerceCountry("country", r["country"]),
      status: coerceText("status", r["status"]),
      // 0105 (ADR-0009): the employee whose custody a `field_custody` location is. This is what
      // lets the CRM resolve a rep's custody location from the ERP rather than from a hand-set
      // map: the rep's `erp_employee_id` against this column.
      custodian_employee_id: coerceRecordId("custodian_employee_id", r["custodian_employee_id"]),
      erp_updated_at: coerceTimestamp("updated_at", r["updated_at"]),
    };
  },
};

/**
 * The ERP's contacts (0151, docs/ADR-0016).
 *
 * Read to VALIDATE an id, like the warehouse mirror: an expense claim names the healthcare
 * professional it benefited, and until this mirror existed any id of the right shape was accepted
 * and grouped on in the transparency report. What is copied is what that check needs — the id and
 * the account the contact belongs to — plus title and the primary flag for a reader. The names,
 * email and phone are `pii` at the ERP, are not shown to the CRM's agent, and are deliberately not
 * read here: a field not copied cannot leak.
 */
export const CONTACT_PROJECTION: SnapshotProjection = {
  name: "contact",
  entity: "Contact",
  table: "crm.contact_snapshot",
  idColumn: "erp_contact_id",
  columns: ["erp_contact_id", "erp_account_id", "title", "is_primary", "erp_updated_at"],
  project(r) {
    return {
      erp_contact_id: coerceRequiredRecordId("id", r["id"]),
      // Required at the ERP and load-bearing here: the rule is "a contact AT the claim's account".
      erp_account_id: coerceRequiredRecordId("account_id", r["account_id"]),
      title: coerceText("title", r["title"]),
      is_primary: coerceBoolean("is_primary", r["is_primary"]),
      erp_updated_at: coerceTimestamp("updated_at", r["updated_at"]),
    };
  },
};

/**
 * The ERP's currencies (0191, docs/ADR-0019).
 *
 * Mirrored because the ERP names a rate's currencies by record id and every CRM amount carries an
 * ISO code: this is the table that joins the two. Nothing else is read from it.
 */
export const CURRENCY_PROJECTION: SnapshotProjection = {
  name: "currency",
  entity: "Currency",
  table: "crm.currency_snapshot",
  idColumn: "erp_currency_id",
  columns: ["erp_currency_id", "code", "name", "decimal_places", "is_active", "erp_updated_at"],
  project(r) {
    const places = coerceDecimal("decimal_places", r["decimal_places"]);
    if (places !== null && !/^\d+(\.0+)?$/.test(places)) {
      throw new CoercionError("decimal_places", r["decimal_places"], "expected a whole number of places");
    }
    return {
      erp_currency_id: coerceRequiredRecordId("id", r["id"]),
      // Required: a currency with no code cannot be matched to any CRM amount, so it is a rejected
      // record rather than a row nothing can use.
      code: coerceRequiredText("code", r["code"]).trim().toUpperCase(),
      name: coerceText("name", r["name"]),
      decimal_places: places === null ? null : Number.parseInt(places, 10),
      is_active: coerceBoolean("is_active", r["is_active"]),
      erp_updated_at: coerceTimestamp("updated_at", r["updated_at"]),
    };
  },
};

/**
 * The ERP's exchange rates (0191, docs/ADR-0019).
 *
 * Read by `crm.fx_quote`, which every marketing conversion goes through: the budget a request draws
 * on, the doctor's annual cap, the approval threshold at the planned date, the cost card and the
 * acquisition report. The date and the rate are required — a rate with neither is not a rate — and
 * the rate must be positive, as the ERP's own column is.
 */
export const EXCHANGE_RATE_PROJECTION: SnapshotProjection = {
  name: "exchange_rate",
  entity: "ExchangeRate",
  table: "crm.exchange_rate_snapshot",
  idColumn: "erp_exchange_rate_id",
  columns: [
    "erp_exchange_rate_id",
    "from_currency_id",
    "to_currency_id",
    "rate_type",
    "rate_date",
    "rate",
    "source",
    "erp_updated_at",
  ],
  project(r) {
    const rateDate = coerceDate("rate_date", r["rate_date"]);
    if (rateDate === null) throw new CoercionError("rate_date", r["rate_date"], "required by the snapshot column but absent");
    const rate = coerceDecimal("rate", r["rate"]);
    if (rate === null) throw new CoercionError("rate", r["rate"], "required by the snapshot column but absent");
    if (rate.startsWith("-") || !/[1-9]/.test(rate)) throw new CoercionError("rate", r["rate"], "a rate must be greater than zero");
    return {
      erp_exchange_rate_id: coerceRequiredRecordId("id", r["id"]),
      from_currency_id: coerceRequiredRecordId("from_currency_id", r["from_currency_id"]),
      to_currency_id: coerceRequiredRecordId("to_currency_id", r["to_currency_id"]),
      rate_type: coerceText("rate_type", r["rate_type"]),
      rate_date: rateDate,
      rate,
      source: coerceText("source", r["source"]),
      erp_updated_at: coerceTimestamp("updated_at", r["updated_at"]),
    };
  },
};

export const PROJECTIONS: readonly SnapshotProjection[] = [
  PRODUCT_PROJECTION,
  REP_PROJECTION,
  ACCOUNT_PROJECTION,
  WAREHOUSE_PROJECTION,
  CONTACT_PROJECTION,
  CURRENCY_PROJECTION,
  EXCHANGE_RATE_PROJECTION,
];

export function projectionFor(name: SnapshotName): SnapshotProjection {
  const found = PROJECTIONS.find((p) => p.name === name);
  if (found === undefined) throw new Error(`unknown snapshot ${JSON.stringify(name)}`);
  return found;
}
