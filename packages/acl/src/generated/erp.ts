// GENERATED FILE — DO NOT EDIT.
//
// Produced by @crm/acl codegen from GET /v1/meta/schema.
// Regenerate with: pnpm erp:codegen && pnpm erp:codegen:baseline
//
// Hand-writing any of this is a bug waiting to happen. The ERP's collection slugs
// moved once already (Opportunity was served as opportunitys until the ERP's ADR-0546 and
// is /v1/opportunities now, the old spelling a deprecated alias), and a non-sortable
// sort quietly falls back to the view's default.

export const SCHEMA_SHA256 = "fac158feeaa025844ebbfdaadc0972d394ddff92d244676e4f0d23f96cff63ac";

/** Account — Sales & CRM. Served at `/v1/accounts`. */
export interface Account {
  readonly id: string;
  readonly name: string;
  readonly legal_name?: string;
  readonly status: "prospect" | "active" | "suspended" | "churned"; // server-defaulted on create
  readonly industry?: string;
  readonly website?: string;
  readonly billing_email: string; // classification: pii
  readonly country?: string;
  readonly vat_number?: string;
  readonly registration_scheme?: "CRN" | "MOM" | "MLS" | "700" | "SAG" | "NAT" | "GCC" | "IQA" | "PAS" | "OTH" | "TL";
  readonly registration_id?: string;
  readonly street?: string;
  readonly building_number?: string;
  readonly district?: string;
  readonly city?: string;
  readonly postal_code?: string;
  readonly emirate?: "AUH" | "DXB" | "SHJ" | "AJM" | "UAQ" | "RAK" | "FUJ";
  readonly governorate?: string;
}

/** Accounting Book — Accounting & GL. Served at `/v1/accounting-books`. */
export interface AccountingBook {
  readonly id: string;
  readonly code: string; // unique
  readonly name: string;
  readonly accounting_standard: "ifrs" | "us_gaap" | "local_gaap" | "tax" | "management"; // server-defaulted on create
  readonly functional_currency: string; // server-defaulted on create
  readonly country?: string;
  readonly is_primary: boolean; // server-defaulted on create
  readonly is_active: boolean; // server-defaulted on create
}

/** Activity — Sales & CRM. Served at `/v1/activities`. */
export interface Activity {
  readonly id: string;
  readonly kind: "call" | "meeting" | "email" | "task" | "note"; // server-defaulted on create
  readonly subject: string;
  readonly notes?: string;
  readonly state: "open" | "done" | "cancelled"; // server-generated (sequence); server-defaulted on create
  readonly due_at?: string;
  readonly outcome?: string;
  readonly owner_user_id?: string;
  readonly lead_id?: string; // -> Lead
  readonly opportunity_id?: string; // -> Opportunity
  readonly account_id?: string; // -> Account
  readonly contact_id?: string; // -> Contact
  readonly quote_id?: string; // -> Quote
}

/** Bank Account — Finance. Served at `/v1/bank-accounts`. */
export interface BankAccount {
  readonly id: string;
  readonly name: string; // unique
  readonly currency: string; // server-defaulted on create
  readonly account_identifier?: string; // classification: commercial_sensitive
  readonly ledger_account_id?: string; // -> LedgerAccount
  readonly is_active: boolean; // server-defaulted on create
}

/** Bank Statement Balance — Finance. Served at `/v1/bank-statement-balances`. */
export interface BankStatementBalance {
  readonly id: string;
  readonly bank_account_id: string; // -> BankAccount
  readonly statement_reference: string; // unique
  readonly file_format: "camt053" | "mt940" | "manual" | "open_banking"; // server-defaulted on create
  readonly opening_date?: string;
  readonly opening_balance?: string | number;
  readonly closing_date: string;
  readonly closing_balance: string | number;
  readonly currency: string; // server-defaulted on create
  readonly lines_add_up?: boolean;
}

/** Bank Statement Line — Finance. Served at `/v1/bank-statement-lines`. */
export interface BankStatementLine {
  readonly id: string;
  readonly bank_account_id: string; // -> BankAccount
  readonly external_id: string; // unique
  readonly booking_date: string;
  readonly value_date?: string;
  readonly amount: string | number;
  readonly currency: string; // server-defaulted on create
  readonly description?: string;
  readonly counterparty?: string; // classification: pii
  readonly reference?: string;
}

/** Bill — Finance. Served at `/v1/bills`. */
export interface Bill {
  readonly id: string;
  readonly bill_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly vendor_id: string; // -> Vendor
  readonly purchase_order_id?: string; // -> PurchaseOrder
  readonly bill_date: string;
  readonly due_date: string;
  readonly state: "draft" | "approved" | "paid" | "overdue" | "void"; // server-generated (sequence); server-defaulted on create
  readonly subtotal: string | number; // server-defaulted on create
  readonly tax_total: string | number; // server-defaulted on create
  readonly total: string | number; // server-defaulted on create
  readonly currency: string; // server-defaulted on create
  readonly withholding_total?: string | number; // server-generated (sequence)
  readonly paid_at?: string; // server-generated (sequence)
  readonly booking_rate?: string | number; // server-generated (sequence)
}

/** Bill Line — Finance. Served at `/v1/bill-lines`. */
export interface BillLine {
  readonly id: string;
  readonly bill_id: string; // -> Bill
  readonly item_id?: string; // -> Item
  readonly description: string;
  readonly quantity: string | number; // server-defaulted on create
  readonly unit_price: string | number;
  readonly amount: string | number; // server-defaulted on create
  readonly tax_code_id?: string; // -> TaxCode
  readonly purchase_order_line_id?: string; // -> PurchaseOrderLine
}

/** Bill Of Materials — Manufacturing. Served at `/v1/bills-of-materials`. */
export interface BillOfMaterials {
  readonly id: string;
  readonly bom_code: string; // unique
  readonly item_id: string; // -> Item
  readonly version: string; // server-defaulted on create
  readonly output_quantity: string | number; // server-defaulted on create
  readonly status: "draft" | "active" | "archived"; // server-defaulted on create
  readonly notes?: string;
}

/** Bom Line — Manufacturing. Served at `/v1/bom-lines`. */
export interface BomLine {
  readonly id: string;
  readonly bom_id: string; // -> BillOfMaterials
  readonly component_item_id: string; // -> Item
  readonly quantity: string | number; // server-defaulted on create
  readonly scrap_pct: string | number; // server-defaulted on create
}

/** Candidate — recruiting. Served at `/v1/candidates`. */
export interface Candidate {
  readonly id: string;
  readonly given_name: string; // classification: pii
  readonly family_name: string; // classification: pii
  readonly email?: string; // classification: pii
  readonly phone?: string; // classification: pii
  readonly location?: string; // classification: pii
  readonly headline?: string;
  readonly years_experience?: string | number;
  readonly skills?: string;
  readonly cv_text?: string; // classification: pii
  readonly cv_file?: unknown; // classification: pii
  readonly pool_status: "active" | "pooled" | "hired" | "anonymised"; // server-generated (sequence); server-defaulted on create
  readonly pool_consent: boolean; // server-defaulted on create
  readonly pool_consent_expires_on?: string; // server-generated (sequence)
  readonly pooled_at?: string; // server-generated (sequence)
  readonly anonymised_at?: string; // server-generated (sequence)
}

/** Contact — Sales & CRM. Served at `/v1/contacts`. */
export interface Contact {
  readonly id: string;
  readonly account_id: string; // -> Account
  readonly given_name: string; // classification: pii
  readonly family_name: string; // classification: pii
  readonly title?: string;
  readonly email: string; // classification: pii
  readonly phone?: string; // classification: pii
  readonly is_primary: boolean; // server-defaulted on create
}

/** Cost Center — Accounting & GL. Served at `/v1/cost-centers`. */
export interface CostCenter {
  readonly id: string;
  readonly code: string; // unique
  readonly name: string;
  readonly parent_id?: string; // -> CostCenter
  readonly manager_id?: string; // -> Employee
  readonly segment: "operating" | "geographic" | "product" | "service" | "other"; // server-defaulted on create
  readonly is_active: boolean; // server-defaulted on create
}

/** Currency — Accounting & GL. Served at `/v1/currencies`. */
export interface Currency {
  readonly id: string;
  readonly code: string; // unique
  readonly name: string;
  readonly symbol?: string;
  readonly decimal_places: string | number; // server-defaulted on create
  readonly is_active: boolean; // server-defaulted on create
}

/** Department — Human Resources. Served at `/v1/departments`. */
export interface Department {
  readonly id: string;
  readonly dept_code: string; // unique
  readonly name: string;
  readonly parent_department_id?: string; // -> Department
  readonly manager_id?: string; // -> Employee
  readonly cost_center?: string;
  readonly status: "active" | "inactive"; // server-defaulted on create
}

/** Employee — Human Resources. Served at `/v1/employees`. */
export interface Employee {
  readonly id: string;
  readonly employee_number: string; // unique
  readonly given_name: string; // classification: pii
  readonly family_name: string; // classification: pii
  readonly work_email: string; // classification: pii
  readonly personal_email?: string; // classification: pii
  readonly phone?: string; // classification: pii
  readonly national_id?: string; // classification: pii
  readonly date_of_birth?: string; // classification: pii
  readonly department_id?: string; // -> Department
  readonly position_id?: string; // -> Position
  readonly manager_id?: string; // -> Employee
  readonly hire_date: string;
  readonly employment_type: "full_time" | "part_time" | "contractor" | "intern" | "temporary"; // server-defaulted on create
  readonly status: "active" | "on_leave" | "suspended" | "terminated"; // server-defaulted on create
  readonly annual_salary?: string | number; // classification: commercial_sensitive
  readonly currency: string; // server-defaulted on create
}

/** Employee Pay Component — payroll. Served at `/v1/employee-pay-components`. */
export interface EmployeePayComponent {
  readonly id: string;
  readonly profile_id: string; // -> PayrollProfile
  readonly component_id: string; // -> PayComponent
  readonly amount: string | number; // classification: commercial_sensitive
  readonly currency: string; // server-defaulted on create
  readonly effective_from: string;
  readonly effective_to?: string;
}

/** Exchange Rate — Accounting & GL. Served at `/v1/exchange-rates`. */
export interface ExchangeRate {
  readonly id: string;
  readonly from_currency_id: string; // -> Currency
  readonly to_currency_id: string; // -> Currency
  readonly rate_type: "spot" | "average" | "closing" | "historical"; // server-defaulted on create
  readonly rate_date: string;
  readonly rate: string | number;
  readonly source: "manual" | "ecb" | "central_bank" | "provider" | "peg"; // server-defaulted on create
  readonly basis?: string;
}

/** Expense — Finance. Served at `/v1/expenses`. */
export interface Expense {
  readonly id: string;
  readonly expense_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly employee_id: string; // -> Employee
  readonly category: "travel" | "meals" | "lodging" | "supplies" | "software" | "training" | "other"; // server-defaulted on create
  readonly amount: string | number;
  readonly currency: string; // server-defaulted on create
  readonly state: "draft" | "submitted" | "approved" | "reimbursed" | "rejected"; // server-generated (sequence); server-defaulted on create
  readonly incurred_on: string;
  readonly description?: string;
  readonly receipt?: unknown;
}

/** Fiscal Period — Accounting & GL. Served at `/v1/fiscal-periods`. */
export interface FiscalPeriod {
  readonly id: string;
  readonly fiscal_year_id: string; // -> FiscalYear
  readonly period_number: string | number;
  readonly name: string;
  readonly start_date: string;
  readonly end_date: string;
  readonly status: "open" | "closing" | "closed" | "locked"; // server-generated (sequence); server-defaulted on create
  readonly is_adjustment: boolean; // server-defaulted on create
  readonly closed_at?: string; // server-generated (sequence)
}

/** Fiscal Year — Accounting & GL. Served at `/v1/fiscal-years`. */
export interface FiscalYear {
  readonly id: string;
  readonly code: string; // unique
  readonly name: string;
  readonly start_date: string;
  readonly end_date: string;
  readonly status: "open" | "closed" | "permanently_closed"; // server-defaulted on create
}

/** Fixed Asset — Assets & Maintenance. Served at `/v1/fixed-assets`. */
export interface FixedAsset {
  readonly id: string;
  readonly asset_tag: string; // unique
  readonly name: string;
  readonly category: "equipment" | "vehicle" | "building" | "furniture" | "it_hardware" | "software" | "other"; // server-defaulted on create
  readonly ledger_account_id?: string; // -> LedgerAccount
  readonly acquisition_date: string;
  readonly acquisition_cost: string | number; // classification: commercial_sensitive
  readonly depreciation_method: "straight_line" | "declining_balance" | "units_of_production" | "none"; // server-defaulted on create
  readonly useful_life_months?: string | number;
  readonly salvage_value?: string | number; // classification: commercial_sensitive
  readonly state: "in_service" | "under_maintenance" | "retired" | "disposed"; // server-generated (sequence); server-defaulted on create
}

/** Goods Receipt — Procurement. Served at `/v1/goods-receipts`. */
export interface GoodsReceipt {
  readonly id: string;
  readonly grn_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly purchase_order_id: string; // -> PurchaseOrder
  readonly warehouse_id: string; // -> Warehouse
  readonly received_date: string;
  readonly received_by?: string;
  readonly status: "draft" | "posted" | "cancelled"; // server-defaulted on create
  readonly notes?: string;
}

/** End-of-service settlement — payroll. Served at `/v1/gratuity-settlements`. */
export interface GratuitySettlement {
  readonly id: string;
  readonly profile_id: string; // -> PayrollProfile
  readonly termination_date: string;
  readonly reason: "resignation" | "termination_by_employer" | "end_of_fixed_term" | "retirement" | "death_or_disability" | "dismissal_for_cause";
  readonly last_basic_monthly: string | number; // classification: commercial_sensitive
  readonly last_monthly_wage: string | number; // classification: commercial_sensitive
  readonly unpaid_leave_days: string | number; // server-defaulted on create
  readonly currency: string; // server-defaulted on create
  readonly status: "draft" | "calculated" | "approved"; // server-generated (sequence); server-defaulted on create
  readonly amount?: string | number; // classification: commercial_sensitive; server-generated (sequence)
  readonly basis?: string; // classification: commercial_sensitive; server-generated (sequence)
  readonly rule_set_id?: string; // server-generated (sequence)
  readonly rule_set_verified?: boolean; // server-generated (sequence)
  readonly calculated_by?: string; // server-generated (sequence)
  readonly calculated_at?: string; // server-generated (sequence)
  readonly approved_by?: string; // server-generated (sequence)
  readonly approved_at?: string; // server-generated (sequence)
}

/** Interview — recruiting. Served at `/v1/interviews`. */
export interface Interview {
  readonly id: string;
  readonly application_id: string; // -> JobApplication
  readonly interview_at: string;
  readonly interviewer_id?: string; // -> Employee
  readonly interview_mode: "in_person" | "video" | "phone_call"; // server-defaulted on create
  readonly interview_status: "scheduled" | "completed" | "cancelled" | "missed"; // server-defaulted on create
  readonly location?: string;
  readonly meeting_link?: string;
  readonly rating?: string | number;
  readonly notes?: string; // classification: pii
}

/** Inventory Opening Balance — Supply Chain & Inventory. Served at `/v1/inventory-opening-balances`. */
export interface InventoryOpeningBalance {
  readonly id: string;
  readonly item_id: string; // -> Item
  readonly warehouse_id: string; // -> Warehouse; unique
  readonly opening_quantity?: string | number; // server-generated (sequence)
  readonly standard_cost?: string | number; // classification: commercial_sensitive; server-generated (sequence)
  readonly pre_revaluation_standard_cost?: string | number; // classification: commercial_sensitive
  readonly opening_value?: string | number; // classification: commercial_sensitive; server-generated (sequence)
  readonly currency?: string; // server-generated (sequence); server-defaulted on create
  readonly journal_entry_id?: string; // server-generated (sequence); -> JournalEntry
}

/** Invoice — Finance. Served at `/v1/invoices`. */
export interface Invoice {
  readonly id: string;
  readonly account_id: string; // -> Account
  readonly invoice_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly state: "draft" | "sent" | "paid" | "overdue" | "void"; // server-generated (sequence); server-defaulted on create
  readonly document_type: "invoice" | "credit_note" | "debit_note"; // server-defaulted on create
  readonly credit_note_of?: string; // -> Invoice
  readonly debit_note_of?: string; // -> Invoice
  readonly preceding_invoice_id?: string; // -> Invoice
  readonly currency: string; // server-defaulted on create
  readonly booking_rate?: string | number; // server-generated (sequence)
  readonly subtotal: string | number; // server-defaulted on create
  readonly tax_total: string | number; // server-defaulted on create
  readonly total: string | number; // server-defaulted on create
  readonly withholding_total?: string | number; // server-generated (sequence)
  readonly issue_date: string;
  readonly due_date: string;
  readonly sent_at?: string;
  readonly paid_at?: string; // server-generated (sequence)
  readonly credit_amount?: string | number;
  readonly notes?: string;
}

/** Invoice Line — Finance. Served at `/v1/invoice-lines`. */
export interface InvoiceLine {
  readonly id: string;
  readonly invoice_id: string; // -> Invoice
  readonly position: string | number;
  readonly description: string;
  readonly quantity: string | number;
  readonly unit_price: string | number;
  readonly tax_rate_pct: string | number; // server-defaulted on create
  readonly tax_code_id?: string; // -> TaxCode
  readonly item_type?: "goods" | "services";
  readonly classification_code?: string;
  readonly item_code_type?: "GS1" | "EGS";
  readonly item_code?: string;
  readonly unit_type?: string;
  readonly line_total: string | number;
}

/** Item — Supply Chain & Inventory. Served at `/v1/items`. */
export interface Item {
  readonly id: string;
  readonly sku: string; // unique
  readonly name: string;
  readonly description?: string;
  readonly item_type: "stock" | "service" | "kit" | "raw_material" | "finished_good" | "consumable"; // server-defaulted on create
  readonly unit_of_measure: "each" | "kg" | "g" | "l" | "ml" | "m" | "cm" | "box" | "pallet" | "hour"; // server-defaulted on create
  readonly category?: string;
  readonly barcode?: string;
  readonly tracking: "none" | "lot" | "serial"; // server-defaulted on create
  readonly expiry_tracked: boolean; // server-defaulted on create
  readonly standard_cost?: string | number; // classification: commercial_sensitive
  readonly list_price?: string | number;
  readonly currency: string; // server-defaulted on create
  readonly reorder_point?: string | number;
  readonly reorder_quantity?: string | number;
  readonly weight_kg?: string | number;
  readonly status: "draft" | "active" | "discontinued"; // server-defaulted on create
}

/** Job Application — recruiting. Served at `/v1/job-applications`. */
export interface JobApplication {
  readonly id: string;
  readonly opening_id: string; // -> JobOpening
  readonly candidate_id: string; // -> Candidate
  readonly stage: "new" | "screening" | "shortlisted" | "interview" | "offer" | "hired" | "rejected" | "talent_pool"; // server-generated (sequence); server-defaulted on create
  readonly source: "careers_page" | "referral" | "agency" | "manual" | "talent_pool"; // server-defaulted on create
  readonly years_experience?: string | number;
  readonly skills?: string;
  readonly location?: string; // classification: pii
  readonly has_work_authorization?: boolean;
  readonly answers?: string; // classification: pii
  readonly cover_letter?: string; // classification: pii
  readonly cv_text?: string; // classification: pii
  readonly cv_file?: unknown; // classification: pii
  readonly consent_to_process: boolean; // server-defaulted on create
  readonly fit_result?: "fit" | "not_fit" | "needs_review"; // server-generated (sequence)
  readonly fit_score?: string | number; // server-generated (sequence)
  readonly fit_reasons?: string; // server-generated (sequence)
  readonly screened_at?: string; // server-generated (sequence)
  readonly override_decision?: "fit" | "not_fit";
  readonly override_reason?: string; // classification: pii
  readonly employee_id?: string; // -> Employee
}

/** Job Opening — recruiting. Served at `/v1/job-openings`. */
export interface JobOpening {
  readonly id: string;
  readonly title: string;
  readonly department_id?: string; // -> Department
  readonly position_id?: string; // -> Position
  readonly hiring_manager_id?: string; // -> Employee
  readonly location?: string;
  readonly work_mode: "on_site" | "hybrid" | "remote"; // server-defaulted on create
  readonly employment_type: "full_time" | "part_time" | "contractor" | "intern" | "temporary"; // server-defaulted on create
  readonly description?: string;
  readonly status: "draft" | "open" | "paused" | "closed"; // server-generated (sequence); server-defaulted on create
  readonly closes_on?: string;
  readonly auto_screening: boolean; // server-defaulted on create
  readonly min_years_experience?: string | number;
  readonly required_skills?: string;
  readonly accepted_locations?: string;
  readonly requires_work_authorization: boolean; // server-defaulted on create
  readonly screening_questions?: string;
  readonly published_at?: string; // server-generated (sequence)
}

/** Journal Entry — Accounting & GL. Served at `/v1/journal-entries`. */
export interface JournalEntry {
  readonly id: string;
  readonly entry_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly entry_date: string;
  readonly book_id?: string; // -> AccountingBook
  readonly fiscal_period_id?: string; // -> FiscalPeriod
  readonly source: "manual" | "invoice" | "bill" | "payment" | "payroll" | "fx_revaluation" | "depreciation" | "system"; // server-defaulted on create
  readonly state: "draft" | "posted" | "reversed"; // server-generated (sequence); server-defaulted on create
  readonly memo?: string;
  readonly posted_at?: string;
}

/** Journal Line — Accounting & GL. Served at `/v1/journal-lines`. */
export interface JournalLine {
  readonly id: string;
  readonly journal_entry_id: string; // -> JournalEntry
  readonly ledger_account_id: string; // -> LedgerAccount
  readonly cost_center_id?: string; // -> CostCenter
  readonly description?: string;
  readonly debit: string | number; // server-defaulted on create
  readonly credit: string | number; // server-defaulted on create
  readonly currency: string; // server-defaulted on create
  readonly fx_rate: string | number; // server-defaulted on create
  readonly functional_debit: string | number; // server-defaulted on create
  readonly functional_credit: string | number; // server-defaulted on create
}

/** Lead — Sales & CRM. Served at `/v1/leads`. */
export interface Lead {
  readonly id: string;
  readonly full_name: string; // classification: pii
  readonly company?: string;
  readonly email?: string; // classification: pii
  readonly phone?: string; // classification: pii
  readonly source: "web" | "referral" | "event" | "outbound" | "partner" | "other"; // server-defaulted on create
  readonly state: "new" | "working" | "qualified" | "converted" | "disqualified"; // server-generated (sequence); server-defaulted on create
  readonly owner_id?: string; // -> Employee
  readonly estimated_value?: string | number; // classification: commercial_sensitive
  readonly notes?: string;
  readonly converted_account_id?: string; // -> Account
  readonly converted_contact_id?: string; // -> Contact
  readonly converted_opportunity_id?: string; // -> Opportunity
}

/** Leave Request — Human Resources. Served at `/v1/leave-requests`. */
export interface LeaveRequest {
  readonly id: string;
  readonly request_number: string; // unique
  readonly employee_id: string; // -> Employee
  readonly leave_type: "annual" | "sick" | "unpaid" | "parental" | "bereavement" | "study"; // server-defaulted on create
  readonly start_date: string;
  readonly end_date: string;
  readonly days: string | number;
  readonly state: "draft" | "submitted" | "approved" | "rejected" | "cancelled"; // server-generated (sequence); server-defaulted on create
  readonly reason?: string;
}

/** Ledger Account — Accounting & GL. Served at `/v1/ledger-accounts`. */
export interface LedgerAccount {
  readonly id: string;
  readonly account_code: string; // unique
  readonly name: string;
  readonly account_type: "asset" | "liability" | "equity" | "revenue" | "expense";
  readonly currency: string; // server-defaulted on create
  readonly is_postable: boolean; // server-defaulted on create
  readonly status: "active" | "archived"; // server-defaulted on create
}

/** Maintenance Order — Assets & Maintenance. Served at `/v1/maintenance-orders`. */
export interface MaintenanceOrder {
  readonly id: string;
  readonly mo_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly fixed_asset_id: string; // -> FixedAsset
  readonly assignee_id?: string; // -> Employee
  readonly kind: "preventive" | "corrective" | "inspection" | "calibration"; // server-defaulted on create
  readonly state: "requested" | "scheduled" | "in_progress" | "completed" | "cancelled"; // server-generated (sequence); server-defaulted on create
  readonly scheduled_date?: string;
  readonly completed_at?: string;
  readonly cost?: string | number; // classification: commercial_sensitive
  readonly description?: string;
}

/** Opportunity — Sales & CRM. Served at `/v1/opportunities`. */
export interface Opportunity {
  readonly id: string;
  readonly name: string;
  readonly account_id: string; // -> Account
  readonly owner_id?: string; // -> Employee
  readonly amount: string | number; // classification: commercial_sensitive; server-defaulted on create
  readonly currency: string; // server-defaulted on create
  readonly probability_pct: string | number; // server-defaulted on create
  readonly stage: "prospecting" | "qualification" | "proposal" | "negotiation" | "won" | "lost"; // server-generated (sequence); server-defaulted on create
  readonly expected_close_date?: string;
  readonly lost_reason?: string;
}

/** Pay Component — payroll. Served at `/v1/pay-components`. */
export interface PayComponent {
  readonly id: string;
  readonly code: string; // unique
  readonly label: string;
  readonly kind: "earning" | "deduction";
  readonly taxable: boolean; // server-defaulted on create
  readonly insurable: boolean; // server-defaulted on create
  readonly pensionable: boolean; // server-defaulted on create
  readonly basic: boolean; // server-defaulted on create
  readonly jurisdiction?: "GB" | "EG" | "SA" | "AE";
  readonly status: "active" | "inactive"; // server-defaulted on create
}

/** Payment — Finance. Served at `/v1/payments`. */
export interface Payment {
  readonly id: string;
  readonly payment_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly direction: "inbound" | "outbound";
  readonly method: "bank_transfer" | "card" | "cash" | "cheque" | "ach" | "wire"; // server-defaulted on create
  readonly account_id?: string; // -> Account
  readonly invoice_id?: string; // -> Invoice
  readonly bill_id?: string; // -> Bill
  readonly amount: string | number;
  readonly cash_amount?: string | number;
  readonly fee_amount?: string | number;
  readonly currency: string; // server-defaulted on create
  readonly state: "draft" | "pending" | "completed" | "failed" | "refunded"; // server-generated (sequence); server-defaulted on create
  readonly paid_at?: string;
  readonly reference?: string;
  readonly bank_reference?: string; // classification: commercial_sensitive
  readonly bank_statement_line_id?: string; // -> BankStatementLine
}

/** Payment Bank Line — Finance. Served at `/v1/payment-bank-lines`. */
export interface PaymentBankLine {
  readonly id: string;
  readonly payment_id: string; // -> Payment
  readonly bank_statement_line_id: string; // -> BankStatementLine; unique
  readonly amount: string | number;
}

/** Payroll Profile — payroll. Served at `/v1/payroll-profiles`. */
export interface PayrollProfile {
  readonly id: string;
  readonly employee_id: string; // -> Employee; unique
  readonly jurisdiction: "GB" | "EG" | "SA" | "AE";
  readonly nationality: string; // classification: pii
  readonly pay_frequency: "monthly" | "weekly" | "fortnightly" | "four_weekly"; // server-defaulted on create
  readonly birth_date?: string; // classification: pii
  readonly hire_date: string;
  readonly termination_date?: string;
  readonly jurisdiction_facts: string; // classification: pii
  readonly bank_facts?: string; // classification: pii
  readonly opening_year_to_date?: string; // classification: commercial_sensitive
  readonly user_id?: string;
  readonly status: "active" | "inactive"; // server-defaulted on create
}

/** Payroll Run — payroll. Served at `/v1/payroll-runs`. */
export interface PayrollRun {
  readonly id: string;
  readonly run_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly jurisdiction: "GB" | "EG" | "SA" | "AE";
  readonly pay_frequency: "monthly" | "weekly" | "fortnightly" | "four_weekly"; // server-defaulted on create
  readonly period_start: string;
  readonly period_end: string;
  readonly pay_date: string;
  readonly status: "draft" | "calculated" | "approved" | "posted" | "paid" | "reversed"; // server-generated (sequence); server-defaulted on create
  readonly tax_year?: string; // server-generated (sequence)
  readonly period_number?: string | number; // server-generated (sequence)
  readonly currency?: string; // server-generated (sequence); server-defaulted on create
  readonly payslip_count?: string | number; // server-generated (sequence)
  readonly refused_count?: string | number; // server-generated (sequence)
  readonly gross_total?: string | number; // classification: commercial_sensitive; server-generated (sequence)
  readonly deductions_total?: string | number; // classification: commercial_sensitive; server-generated (sequence)
  readonly net_total?: string | number; // classification: commercial_sensitive; server-generated (sequence)
  readonly employer_cost_total?: string | number; // classification: commercial_sensitive; server-generated (sequence)
  readonly calculated_by?: string; // server-generated (sequence)
  readonly calculated_at?: string; // server-generated (sequence)
  readonly approved_by?: string; // server-generated (sequence)
  readonly approved_at?: string; // server-generated (sequence)
  readonly journal_entry_id?: string; // server-generated (sequence); -> JournalEntry
  readonly payment_entry_id?: string; // server-generated (sequence); -> JournalEntry
  readonly reversal_entry_id?: string; // server-generated (sequence); -> JournalEntry
  readonly paid_at?: string; // server-generated (sequence)
  readonly notes?: string;
}

/** Payslip — payroll. Served at `/v1/payslips`. */
export interface Payslip {
  readonly id: string;
  readonly run_id: string; // -> PayrollRun
  readonly profile_id: string; // -> PayrollProfile
  readonly employee_id: string; // -> Employee
  readonly status: "calculated" | "refused" | "posted" | "paid" | "reversed";
  readonly refusal_code?: string;
  readonly refusal_detail?: string; // classification: commercial_sensitive
  readonly rule_set_id?: string;
  readonly rule_set_verified?: boolean;
  readonly currency: string; // server-defaulted on create
  readonly gross?: string | number; // classification: commercial_sensitive
  readonly deductions_total?: string | number; // classification: commercial_sensitive
  readonly net?: string | number; // classification: commercial_sensitive
  readonly employer_cost?: string | number; // classification: commercial_sensitive
  readonly tax_year?: string;
  readonly period_start: string;
  readonly period_end: string;
  readonly pay_date: string;
  readonly year_to_date?: string; // classification: commercial_sensitive
  readonly warnings?: string; // classification: commercial_sensitive
  readonly paid_at?: string;
}

/** Payslip Line — payroll. Served at `/v1/payslip-lines`. */
export interface PayslipLine {
  readonly id: string;
  readonly payslip_id: string; // -> Payslip
  readonly line_number: string | number;
  readonly code: string;
  readonly label: string;
  readonly kind: "earning" | "deduction" | "employer_contribution" | "information";
  readonly amount: string | number; // classification: commercial_sensitive
  readonly currency: string; // server-defaulted on create
  readonly statutory: boolean; // server-defaulted on create
  readonly basic: boolean; // server-defaulted on create
  readonly liability?: "income_tax" | "social_insurance_employee" | "social_insurance_employer" | "pension_employee" | "pension_employer" | "student_loan" | "other_statutory" | "other_deduction" | "end_of_service";
  readonly basis?: string; // classification: commercial_sensitive
}

/** Position — Human Resources. Served at `/v1/positions`. */
export interface Position {
  readonly id: string;
  readonly code: string; // unique
  readonly title: string;
  readonly department_id: string; // -> Department
  readonly job_grade: "intern" | "junior" | "mid" | "senior" | "lead" | "manager" | "director" | "executive"; // server-defaulted on create
  readonly headcount: string | number; // server-defaulted on create
  readonly status: "open" | "filled" | "frozen" | "closed"; // server-defaulted on create
}

/** Price List — Pricing & Tax. Served at `/v1/price-lists`. */
export interface PriceList {
  readonly id: string;
  readonly code: string; // unique
  readonly name: string;
  readonly currency: string; // server-defaulted on create
  readonly valid_from?: string;
  readonly valid_to?: string;
  readonly is_active: boolean; // server-defaulted on create
}

/** Price List Item — Pricing & Tax. Served at `/v1/price-list-items`. */
export interface PriceListItem {
  readonly id: string;
  readonly price_list_id: string; // -> PriceList
  readonly item_id: string; // -> Item
  readonly unit_price: string | number;
  readonly min_quantity: string | number; // server-defaulted on create
}

/** Project — Projects & Services. Served at `/v1/projects`. */
export interface Project {
  readonly id: string;
  readonly project_code: string; // unique
  readonly name: string;
  readonly account_id?: string; // -> Account
  readonly manager_id?: string; // -> Employee
  readonly state: "planning" | "active" | "on_hold" | "completed" | "cancelled"; // server-generated (sequence); server-defaulted on create
  readonly start_date?: string;
  readonly end_date?: string;
  readonly budget?: string | number; // classification: commercial_sensitive
  readonly currency: string; // server-defaulted on create
}

/** Project Task — Projects & Services. Served at `/v1/project-tasks`. */
export interface ProjectTask {
  readonly id: string;
  readonly project_id: string; // -> Project
  readonly name: string;
  readonly assignee_id?: string; // -> Employee
  readonly state: "todo" | "in_progress" | "review" | "done" | "cancelled"; // server-generated (sequence); server-defaulted on create
  readonly priority: "low" | "medium" | "high" | "urgent"; // server-defaulted on create
  readonly due_date?: string;
  readonly estimated_hours?: string | number;
}

/** Purchase Order — Procurement. Served at `/v1/purchase-orders`. */
export interface PurchaseOrder {
  readonly id: string;
  readonly po_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly vendor_id: string; // -> Vendor
  readonly warehouse_id?: string; // -> Warehouse
  readonly state: "draft" | "submitted" | "approved" | "received" | "closed" | "cancelled"; // server-generated (sequence); server-defaulted on create
  readonly order_date: string;
  readonly expected_date?: string;
  readonly subtotal: string | number; // server-defaulted on create
  readonly tax_total: string | number; // server-defaulted on create
  readonly total: string | number; // server-defaulted on create
  readonly currency: string; // server-defaulted on create
  readonly notes?: string;
}

/** Purchase Order Line — Procurement. Served at `/v1/purchase-order-lines`. */
export interface PurchaseOrderLine {
  readonly id: string;
  readonly purchase_order_id: string; // -> PurchaseOrder
  readonly item_id: string; // -> Item
  readonly description?: string;
  readonly quantity: string | number;
  readonly unit_price: string | number;
  readonly received_quantity: string | number; // server-generated (sequence); server-defaulted on create
  readonly line_total: string | number; // server-defaulted on create
}

/** Quote — Sales & CRM. Served at `/v1/quotes`. */
export interface Quote {
  readonly id: string;
  readonly quote_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly account_id: string; // -> Account
  readonly opportunity_id?: string; // -> Opportunity
  readonly state: "draft" | "sent" | "accepted" | "rejected" | "expired"; // server-generated (sequence); server-defaulted on create
  readonly valid_until?: string;
  readonly currency: string; // server-defaulted on create
  readonly subtotal: string | number; // server-defaulted on create
  readonly tax_total: string | number; // server-defaulted on create
  readonly total: string | number; // server-defaulted on create
}

/** Quote Line — Sales & CRM. Served at `/v1/quote-lines`. */
export interface QuoteLine {
  readonly id: string;
  readonly quote_id: string; // -> Quote
  readonly item_id?: string; // -> Item
  readonly description: string;
  readonly quantity: string | number; // server-defaulted on create
  readonly unit_price: string | number;
  readonly discount_pct: string | number; // server-defaulted on create
  readonly line_total: string | number; // server-defaulted on create
}

/** Sales Order — Sales & CRM. Served at `/v1/sales-orders`. */
export interface SalesOrder {
  readonly id: string;
  readonly so_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly account_id: string; // -> Account
  readonly quote_id?: string; // -> Quote
  readonly state: "draft" | "confirmed" | "fulfilled" | "invoiced" | "closed" | "cancelled"; // server-generated (sequence); server-defaulted on create
  readonly order_date: string;
  readonly requested_delivery_date?: string;
  readonly currency: string; // server-defaulted on create
  readonly subtotal: string | number; // server-defaulted on create
  readonly tax_total: string | number; // server-defaulted on create
  readonly total: string | number; // server-defaulted on create
}

/** Sales Order Line — Sales & CRM. Served at `/v1/sales-order-lines`. */
export interface SalesOrderLine {
  readonly id: string;
  readonly sales_order_id: string; // -> SalesOrder
  readonly item_id?: string; // -> Item
  readonly description: string;
  readonly quantity: string | number; // server-defaulted on create
  readonly fulfilled_quantity: string | number; // server-defaulted on create
  readonly unit_price: string | number;
  readonly line_total: string | number; // server-defaulted on create
}

/** Shipment — Sales & CRM. Served at `/v1/shipments`. */
export interface Shipment {
  readonly id: string;
  readonly shipment_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly sales_order_id: string; // -> SalesOrder
  readonly warehouse_id?: string; // -> Warehouse
  readonly state: "pending" | "picked" | "packed" | "shipped" | "delivered" | "cancelled"; // server-generated (sequence); server-defaulted on create
  readonly carrier?: string;
  readonly tracking_number?: string;
  readonly shipped_at?: string;
  readonly delivered_at?: string;
  readonly tracking_status?: "awaiting_pickup" | "in_transit" | "delivered" | "exception" | "not_reported";
  readonly tracking_status_at?: string;
}

/** Stock Level — Supply Chain & Inventory. Served at `/v1/stock-levels`. */
export interface StockLevel {
  readonly id: string;
  readonly item_id: string; // -> Item
  readonly warehouse_id: string; // -> Warehouse
  readonly quantity_on_hand: string | number; // server-defaulted on create
  readonly quantity_reserved: string | number; // server-defaulted on create
  readonly quantity_incoming: string | number; // server-defaulted on create
  readonly bin_location?: string;
  readonly last_counted_at?: string;
}

/** Stock Movement — Supply Chain & Inventory. Served at `/v1/stock-movements`. */
export interface StockMovement {
  readonly id: string;
  readonly item_id: string; // -> Item
  readonly warehouse_id: string; // -> Warehouse
  readonly movement_type: "receipt" | "issue" | "transfer_in" | "transfer_out" | "adjustment" | "return" | "sample_disbursement" | "destruction";
  readonly quantity: string | number;
  readonly reference?: string;
  readonly reason?: string;
  readonly occurred_at: string;
  readonly lot_number?: string;
  readonly expiry_date?: string;
  readonly serial_numbers?: string;
  readonly transfer_out_movement_id?: string; // -> StockMovement
  readonly destination_warehouse_id?: string; // -> Warehouse
  readonly recipient_reference?: string; // classification: pii
  readonly responsible_employee_id?: string; // -> Employee
  readonly witness_employee_id?: string; // -> Employee
}

/** Tax Code — Pricing & Tax. Served at `/v1/tax-codes`. */
export interface TaxCode {
  readonly id: string;
  readonly code: string; // unique
  readonly name: string;
  readonly rate_pct: string | number; // server-defaulted on create
  readonly kind: "sales" | "purchase" | "vat" | "gst" | "withholding" | "exempt"; // server-defaulted on create
  readonly jurisdiction?: string;
  readonly gl_account_code?: string;
  readonly vat_category?: "S" | "Z" | "E" | "O" | "AE";
  readonly exemption_code?: string;
  readonly eta_tax_type?: "T1" | "T2" | "T3" | "T4" | "T5" | "T6" | "T7" | "T8" | "T9" | "T10" | "T11" | "T12" | "T13" | "T14" | "T15" | "T16" | "T17" | "T18" | "T19" | "T20";
  readonly eta_tax_subtype?: string;
  readonly is_active: boolean; // server-defaulted on create
}

/** Tax Jurisdiction — Pricing & Tax. Served at `/v1/tax-jurisdictions`. */
export interface TaxJurisdiction {
  readonly id: string;
  readonly code: string; // unique
  readonly name: string;
  readonly country: string;
  readonly region?: string;
  readonly tax_regime: "vat" | "gst" | "sales_tax" | "consumption_tax" | "none"; // server-defaulted on create
  readonly registration_number?: string; // classification: commercial_sensitive
  readonly filing_currency: string; // server-defaulted on create
  readonly is_active: boolean; // server-defaulted on create
}

/** Tax Return — Pricing & Tax. Served at `/v1/tax-returns`. */
export interface TaxReturn {
  readonly id: string;
  readonly return_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly jurisdiction_id: string; // -> TaxJurisdiction
  readonly fiscal_period_id: string; // -> FiscalPeriod
  readonly return_type: "vat" | "gst" | "sales_tax" | "withholding" | "consumption_tax"; // server-defaulted on create
  readonly period_start: string;
  readonly period_end: string;
  readonly output_tax: string | number; // server-defaulted on create
  readonly input_tax: string | number; // server-defaulted on create
  readonly net_payable: string | number; // server-defaulted on create
  readonly currency: string; // server-defaulted on create
  readonly state: "draft" | "ready" | "filed" | "paid" | "amended"; // server-generated (sequence); server-defaulted on create
  readonly filed_at?: string;
  readonly filing_reference?: string;
  readonly credit_disposition?: "refund_received" | "carried_forward";
  readonly remitted_at?: string; // server-generated (sequence)
  readonly remittance_entry_number?: string; // server-generated (sequence)
  readonly remittance_count?: string | number; // server-generated (sequence)
}

/** Tax Rule — Pricing & Tax. Served at `/v1/tax-rules`. */
export interface TaxRule {
  readonly id: string;
  readonly jurisdiction_id: string; // -> TaxJurisdiction
  readonly tax_code_id: string; // -> TaxCode
  readonly name: string;
  readonly applies_to: "sales" | "purchase" | "both"; // server-defaulted on create
  readonly rate_category: "standard" | "reduced" | "super_reduced" | "zero" | "exempt"; // server-defaulted on create
  readonly rate_pct: string | number; // server-defaulted on create
  readonly is_compound: boolean; // server-defaulted on create
  readonly reverse_charge: boolean; // server-defaulted on create
  readonly priority: string | number; // server-defaulted on create
  readonly effective_from: string;
  readonly effective_to?: string;
}

/** Timesheet — Projects & Services. Served at `/v1/timesheets`. */
export interface Timesheet {
  readonly id: string;
  readonly employee_id: string; // -> Employee
  readonly project_id?: string; // -> Project
  readonly project_task_id?: string; // -> ProjectTask
  readonly work_date: string;
  readonly hours: string | number;
  readonly billable: boolean; // server-defaulted on create
  readonly state: "draft" | "submitted" | "approved" | "rejected"; // server-generated (sequence); server-defaulted on create
  readonly notes?: string;
}

/** Vendor — Procurement. Served at `/v1/vendors`. */
export interface Vendor {
  readonly id: string;
  readonly vendor_code: string; // unique
  readonly name: string;
  readonly legal_name?: string;
  readonly tax_id?: string; // classification: commercial_sensitive
  readonly contact_email?: string; // classification: pii
  readonly contact_phone?: string; // classification: pii
  readonly country?: string;
  readonly payment_terms: "net_15" | "net_30" | "net_45" | "net_60" | "due_on_receipt" | "prepaid"; // server-defaulted on create
  readonly currency: string; // server-defaulted on create
  readonly status: "prospect" | "active" | "on_hold" | "blacklisted" | "inactive"; // server-defaulted on create
}

/** Warehouse — Supply Chain & Inventory. Served at `/v1/warehouses`. */
export interface Warehouse {
  readonly id: string;
  readonly code: string; // unique
  readonly name: string;
  readonly warehouse_type: "distribution" | "retail" | "transit" | "manufacturing" | "virtual" | "field_custody"; // server-defaulted on create
  readonly custodian_employee_id?: string; // -> Employee
  readonly address_line1?: string;
  readonly city?: string;
  readonly country?: string;
  readonly status: "active" | "inactive" | "closed"; // server-defaulted on create
}

/** Wht Certificate — Finance. Served at `/v1/wht-certificates`. */
export interface WhtCertificate {
  readonly id: string;
  readonly certificate_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly invoice_id?: string; // -> Invoice
  readonly account_id?: string; // -> Account
  readonly certificate_ref?: string;
  readonly amount: string | number;
  readonly currency: string; // server-defaulted on create
  readonly issue_date: string;
  readonly state: "draft" | "confirmed" | "void"; // server-defaulted on create
  readonly confirmed_at?: string;
}

/** Work Order — Manufacturing. Served at `/v1/work-orders`. */
export interface WorkOrder {
  readonly id: string;
  readonly wo_number: string; // server-generated (sequence); server-defaulted on create; unique
  readonly item_id: string; // -> Item
  readonly bom_id?: string; // -> BillOfMaterials
  readonly warehouse_id?: string; // -> Warehouse
  readonly quantity: string | number; // server-defaulted on create
  readonly completed_quantity: string | number; // server-defaulted on create
  readonly state: "planned" | "released" | "in_progress" | "completed" | "cancelled"; // server-generated (sequence); server-defaulted on create
  readonly planned_start?: string;
  readonly planned_end?: string;
}

/** The server's own answer for each entity — slugs, and what may be filtered or sorted. */
export const ERP_ENTITY_META = {
  Account: {
    slug: "accounts",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["name", "status", "industry", "billing_email", "country"] as const,
    sortable: ["name", "status", "industry", "billing_email", "country"] as const,
    searchable: ["name", "industry", "billing_email"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  AccountingBook: {
    slug: "accounting-books",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: [] as const,
    sortable: [] as const,
    searchable: ["code", "name", "functional_currency"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Activity: {
    slug: "activities",
    legacySlug: "activitys", // deprecated alias; never requested
    stateField: "state",
    filterable: ["subject", "kind", "state", "due_at", "owner_user_id", "opportunity_id", "account_id", "lead_id", "contact_id", "quote_id"] as const,
    sortable: ["subject", "kind", "state", "due_at", "owner_user_id", "opportunity_id", "account_id"] as const,
    searchable: ["subject"] as const,
    transitions: ["complete", "cancel", "reopen"] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  BankAccount: {
    slug: "bank-accounts",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["ledger_account_id"] as const,
    sortable: [] as const,
    searchable: ["name", "currency", "account_identifier"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  BankStatementBalance: {
    slug: "bank-statement-balances",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["bank_account_id"] as const,
    sortable: [] as const,
    searchable: ["statement_reference", "currency"] as const,
    transitions: [] as const,
    numericFields: ["opening_balance", "closing_balance"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  BankStatementLine: {
    slug: "bank-statement-lines",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["booking_date", "amount", "currency", "description", "reference", "bank_account_id"] as const,
    sortable: ["booking_date", "amount", "currency", "description", "reference"] as const,
    searchable: ["currency", "description", "reference"] as const,
    transitions: [] as const,
    numericFields: ["amount"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Bill: {
    slug: "bills",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["bill_number", "vendor_id", "bill_date", "due_date", "state", "total", "purchase_order_id"] as const,
    sortable: ["bill_number", "vendor_id", "bill_date", "due_date", "state", "total"] as const,
    searchable: ["bill_number"] as const,
    transitions: ["approve", "mark_overdue", "mark_paid", "void"] as const,
    numericFields: ["subtotal", "tax_total", "total", "withholding_total", "booking_rate"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  BillLine: {
    slug: "bill-lines",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["bill_id", "item_id", "tax_code_id", "purchase_order_line_id"] as const,
    sortable: [] as const,
    searchable: ["description"] as const,
    transitions: [] as const,
    numericFields: ["quantity", "unit_price", "amount"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  BillOfMaterials: {
    slug: "bills-of-materials",
    legacySlug: "bill-of-materialss", // deprecated alias; never requested
    stateField: null,
    filterable: ["item_id"] as const,
    sortable: [] as const,
    searchable: ["bom_code", "version", "notes"] as const,
    transitions: [] as const,
    numericFields: ["output_quantity"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  BomLine: {
    slug: "bom-lines",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["bom_id", "component_item_id"] as const,
    sortable: [] as const,
    searchable: [] as const,
    transitions: [] as const,
    numericFields: ["quantity", "scrap_pct"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Candidate: {
    slug: "candidates",
    legacySlug: null, // deprecated alias; never requested
    stateField: "pool_status",
    filterable: ["given_name", "family_name", "headline", "skills", "pool_status", "pool_consent_expires_on"] as const,
    sortable: ["given_name", "family_name", "headline", "skills", "pool_status", "pool_consent_expires_on"] as const,
    searchable: ["given_name", "family_name", "headline", "skills"] as const,
    transitions: ["add_to_pool", "remove_from_pool", "mark_hired", "anonymise"] as const,
    numericFields: ["years_experience"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Contact: {
    slug: "contacts",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["account_id"] as const,
    sortable: [] as const,
    searchable: ["given_name", "family_name", "title", "email", "phone"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  CostCenter: {
    slug: "cost-centers",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["parent_id", "manager_id"] as const,
    sortable: [] as const,
    searchable: ["code", "name"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Currency: {
    slug: "currencies",
    legacySlug: "currencys", // deprecated alias; never requested
    stateField: null,
    filterable: [] as const,
    sortable: [] as const,
    searchable: ["code", "name", "symbol"] as const,
    transitions: [] as const,
    numericFields: ["decimal_places"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Department: {
    slug: "departments",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["dept_code", "name", "cost_center", "status", "parent_department_id", "manager_id"] as const,
    sortable: ["dept_code", "name", "cost_center", "status"] as const,
    searchable: ["dept_code", "name", "cost_center"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Employee: {
    slug: "employees",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["employee_number", "given_name", "family_name", "work_email", "department_id", "status", "position_id", "manager_id"] as const,
    sortable: ["employee_number", "given_name", "family_name", "work_email", "department_id", "status"] as const,
    searchable: ["employee_number", "given_name", "family_name", "work_email"] as const,
    transitions: [] as const,
    numericFields: ["annual_salary"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  EmployeePayComponent: {
    slug: "employee-pay-components",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["profile_id", "component_id", "currency", "effective_from", "effective_to"] as const,
    sortable: ["profile_id", "component_id", "currency", "effective_from", "effective_to"] as const,
    searchable: ["currency"] as const,
    transitions: [] as const,
    numericFields: ["amount"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  ExchangeRate: {
    slug: "exchange-rates",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["from_currency_id", "to_currency_id"] as const,
    sortable: [] as const,
    searchable: ["basis"] as const,
    transitions: [] as const,
    numericFields: ["rate"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Expense: {
    slug: "expenses",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["expense_number", "employee_id", "category", "amount", "state", "incurred_on"] as const,
    sortable: ["expense_number", "employee_id", "category", "amount", "state", "incurred_on"] as const,
    searchable: ["expense_number"] as const,
    transitions: ["submit", "approve", "reimburse", "reject"] as const,
    numericFields: ["amount"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  FiscalPeriod: {
    slug: "fiscal-periods",
    legacySlug: null, // deprecated alias; never requested
    stateField: "status",
    filterable: ["status", "fiscal_year_id"] as const,
    sortable: [] as const,
    searchable: ["name"] as const,
    transitions: ["start_close", "close", "reopen", "lock"] as const,
    numericFields: ["period_number"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  FiscalYear: {
    slug: "fiscal-years",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: [] as const,
    sortable: [] as const,
    searchable: ["code", "name"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  FixedAsset: {
    slug: "fixed-assets",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["state", "ledger_account_id"] as const,
    sortable: [] as const,
    searchable: ["asset_tag", "name"] as const,
    transitions: ["send_to_maintenance", "return_to_service", "retire", "dispose"] as const,
    numericFields: ["acquisition_cost", "useful_life_months", "salvage_value"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  GoodsReceipt: {
    slug: "goods-receipts",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["grn_number", "purchase_order_id", "warehouse_id", "received_date", "status"] as const,
    sortable: ["grn_number", "purchase_order_id", "warehouse_id", "received_date", "status"] as const,
    searchable: ["grn_number"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  GratuitySettlement: {
    slug: "gratuity-settlements",
    legacySlug: null, // deprecated alias; never requested
    stateField: "status",
    filterable: ["profile_id", "termination_date", "reason", "status", "rule_set_id"] as const,
    sortable: ["profile_id", "termination_date", "reason", "status", "rule_set_id"] as const,
    searchable: ["rule_set_id"] as const,
    transitions: ["calculate", "approve", "reopen"] as const,
    numericFields: ["last_basic_monthly", "last_monthly_wage", "unpaid_leave_days", "amount"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Interview: {
    slug: "interviews",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["application_id", "interview_at", "interviewer_id", "interview_mode", "interview_status"] as const,
    sortable: ["application_id", "interview_at", "interviewer_id", "interview_mode", "interview_status"] as const,
    searchable: [] as const,
    transitions: [] as const,
    numericFields: ["rating"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  InventoryOpeningBalance: {
    slug: "inventory-opening-balances",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["item_id", "warehouse_id", "journal_entry_id"] as const,
    sortable: [] as const,
    searchable: ["currency"] as const,
    transitions: [] as const,
    numericFields: ["opening_quantity", "standard_cost", "pre_revaluation_standard_cost", "opening_value"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Invoice: {
    slug: "invoices",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["invoice_number", "account_id", "state", "total", "currency", "due_date", "credit_note_of", "debit_note_of", "preceding_invoice_id"] as const,
    sortable: ["invoice_number", "account_id", "state", "total", "currency", "due_date"] as const,
    searchable: ["invoice_number", "currency"] as const,
    transitions: ["send", "mark_overdue", "mark_paid", "void"] as const,
    numericFields: ["booking_rate", "subtotal", "tax_total", "total", "withholding_total", "credit_amount"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  InvoiceLine: {
    slug: "invoice-lines",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["invoice_id", "tax_code_id"] as const,
    sortable: [] as const,
    searchable: ["description", "classification_code", "item_code", "unit_type"] as const,
    transitions: [] as const,
    numericFields: ["position", "quantity", "unit_price", "tax_rate_pct", "line_total"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Item: {
    slug: "items",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["sku", "name", "item_type", "category", "list_price", "status"] as const,
    sortable: ["sku", "name", "item_type", "category", "list_price", "status"] as const,
    searchable: ["sku", "name", "category"] as const,
    transitions: [] as const,
    numericFields: ["standard_cost", "list_price", "reorder_point", "reorder_quantity", "weight_kg"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  JobApplication: {
    slug: "job-applications",
    legacySlug: null, // deprecated alias; never requested
    stateField: "stage",
    filterable: ["candidate_id", "opening_id", "stage", "fit_result", "fit_score", "source", "employee_id"] as const,
    sortable: ["candidate_id", "opening_id", "stage", "fit_result", "fit_score", "source"] as const,
    searchable: [] as const,
    transitions: ["begin_review", "shortlist", "schedule_interview", "make_offer", "hire", "reject", "move_to_pool"] as const,
    numericFields: ["years_experience", "fit_score"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  JobOpening: {
    slug: "job-openings",
    legacySlug: null, // deprecated alias; never requested
    stateField: "status",
    filterable: ["title", "status", "department_id", "location", "employment_type", "closes_on", "position_id", "hiring_manager_id"] as const,
    sortable: ["title", "status", "department_id", "location", "employment_type", "closes_on"] as const,
    searchable: ["title", "location"] as const,
    transitions: ["publish", "pause", "resume", "close", "reopen"] as const,
    numericFields: ["min_years_experience"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  JournalEntry: {
    slug: "journal-entries",
    legacySlug: "journal-entrys", // deprecated alias; never requested
    stateField: "state",
    filterable: ["entry_number", "entry_date", "source", "state", "book_id", "fiscal_period_id"] as const,
    sortable: ["entry_number", "entry_date", "source", "state"] as const,
    searchable: ["entry_number"] as const,
    transitions: ["post", "reverse"] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  JournalLine: {
    slug: "journal-lines",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["journal_entry_id", "ledger_account_id", "cost_center_id"] as const,
    sortable: [] as const,
    searchable: ["description", "currency"] as const,
    transitions: [] as const,
    numericFields: ["debit", "credit", "fx_rate", "functional_debit", "functional_credit"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Lead: {
    slug: "leads",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["state", "owner_id", "converted_account_id", "converted_contact_id", "converted_opportunity_id"] as const,
    sortable: [] as const,
    searchable: ["full_name", "company", "email", "phone", "notes"] as const,
    transitions: ["start_working", "qualify", "convert", "disqualify"] as const,
    numericFields: ["estimated_value"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  LeaveRequest: {
    slug: "leave-requests",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["request_number", "employee_id", "leave_type", "start_date", "end_date", "state"] as const,
    sortable: ["request_number", "employee_id", "leave_type", "start_date", "end_date", "state"] as const,
    searchable: ["request_number"] as const,
    transitions: ["submit", "approve", "reject", "cancel"] as const,
    numericFields: ["days"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  LedgerAccount: {
    slug: "ledger-accounts",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["account_code", "name", "account_type", "status"] as const,
    sortable: ["account_code", "name", "account_type", "status"] as const,
    searchable: ["account_code", "name"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  MaintenanceOrder: {
    slug: "maintenance-orders",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["state", "fixed_asset_id", "assignee_id"] as const,
    sortable: [] as const,
    searchable: ["mo_number", "description"] as const,
    transitions: ["schedule", "start", "complete", "cancel"] as const,
    numericFields: ["cost"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Opportunity: {
    slug: "opportunities",
    legacySlug: "opportunitys", // deprecated alias; never requested
    stateField: "stage",
    filterable: ["stage", "account_id", "owner_id"] as const,
    sortable: [] as const,
    searchable: ["name", "currency", "lost_reason"] as const,
    transitions: ["advance_to_qualification", "advance_to_proposal", "advance_to_negotiation", "win", "lose"] as const,
    numericFields: ["amount", "probability_pct"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  PayComponent: {
    slug: "pay-components",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["code", "label", "kind", "jurisdiction", "status"] as const,
    sortable: ["code", "label", "kind", "jurisdiction", "status"] as const,
    searchable: ["code", "label"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Payment: {
    slug: "payments",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["payment_number", "direction", "method", "amount", "currency", "state", "account_id", "invoice_id", "bill_id", "bank_statement_line_id"] as const,
    sortable: ["payment_number", "direction", "method", "amount", "currency", "state"] as const,
    searchable: ["payment_number", "currency"] as const,
    transitions: ["submit", "complete", "fail", "refund"] as const,
    numericFields: ["amount", "cash_amount", "fee_amount"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  PaymentBankLine: {
    slug: "payment-bank-lines",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["payment_id", "bank_statement_line_id"] as const,
    sortable: [] as const,
    searchable: [] as const,
    transitions: [] as const,
    numericFields: ["amount"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  PayrollProfile: {
    slug: "payroll-profiles",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["employee_id", "jurisdiction", "pay_frequency", "hire_date", "user_id", "status"] as const,
    sortable: ["employee_id", "jurisdiction", "pay_frequency", "hire_date", "user_id", "status"] as const,
    searchable: ["user_id"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  PayrollRun: {
    slug: "payroll-runs",
    legacySlug: null, // deprecated alias; never requested
    stateField: "status",
    filterable: ["run_number", "jurisdiction", "pay_frequency", "period_start", "period_end", "pay_date", "status", "journal_entry_id", "payment_entry_id", "reversal_entry_id"] as const,
    sortable: ["run_number", "jurisdiction", "pay_frequency", "period_start", "period_end", "pay_date", "status"] as const,
    searchable: ["run_number"] as const,
    transitions: ["calculate", "approve", "reopen", "post", "pay", "reverse"] as const,
    numericFields: ["period_number", "payslip_count", "refused_count", "gross_total", "deductions_total", "net_total", "employer_cost_total"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Payslip: {
    slug: "payslips",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["run_id", "employee_id", "profile_id", "status", "refusal_code", "rule_set_id", "period_end"] as const,
    sortable: ["run_id", "employee_id", "profile_id", "status", "refusal_code", "rule_set_id", "period_end"] as const,
    searchable: ["refusal_code", "rule_set_id"] as const,
    transitions: [] as const,
    numericFields: ["gross", "deductions_total", "net", "employer_cost"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  PayslipLine: {
    slug: "payslip-lines",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["payslip_id", "line_number", "code", "label", "kind", "liability"] as const,
    sortable: ["payslip_id", "line_number", "code", "label", "kind", "liability"] as const,
    searchable: ["code", "label"] as const,
    transitions: [] as const,
    numericFields: ["line_number", "amount"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Position: {
    slug: "positions",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["code", "title", "department_id", "job_grade", "status"] as const,
    sortable: ["code", "title", "department_id", "job_grade", "status"] as const,
    searchable: ["code", "title"] as const,
    transitions: [] as const,
    numericFields: ["headcount"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  PriceList: {
    slug: "price-lists",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: [] as const,
    sortable: [] as const,
    searchable: ["code", "name", "currency"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  PriceListItem: {
    slug: "price-list-items",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["price_list_id", "item_id"] as const,
    sortable: [] as const,
    searchable: [] as const,
    transitions: [] as const,
    numericFields: ["unit_price", "min_quantity"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Project: {
    slug: "projects",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["state", "account_id", "manager_id"] as const,
    sortable: [] as const,
    searchable: ["project_code", "name", "currency"] as const,
    transitions: ["activate", "hold", "resume", "complete", "cancel"] as const,
    numericFields: ["budget"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  ProjectTask: {
    slug: "project-tasks",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["state", "project_id", "assignee_id"] as const,
    sortable: [] as const,
    searchable: ["name"] as const,
    transitions: ["start", "submit_review", "complete", "cancel"] as const,
    numericFields: ["estimated_hours"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  PurchaseOrder: {
    slug: "purchase-orders",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["po_number", "vendor_id", "state", "order_date", "total", "currency", "warehouse_id"] as const,
    sortable: ["po_number", "vendor_id", "state", "order_date", "total", "currency"] as const,
    searchable: ["po_number", "currency"] as const,
    transitions: ["submit", "approve", "receive", "close", "cancel"] as const,
    numericFields: ["subtotal", "tax_total", "total"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  PurchaseOrderLine: {
    slug: "purchase-order-lines",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["purchase_order_id", "item_id"] as const,
    sortable: [] as const,
    searchable: ["description"] as const,
    transitions: [] as const,
    numericFields: ["quantity", "unit_price", "received_quantity", "line_total"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Quote: {
    slug: "quotes",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["state", "account_id", "opportunity_id"] as const,
    sortable: [] as const,
    searchable: ["quote_number", "currency"] as const,
    transitions: ["send", "accept", "reject", "expire"] as const,
    numericFields: ["subtotal", "tax_total", "total"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  QuoteLine: {
    slug: "quote-lines",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["quote_id", "item_id"] as const,
    sortable: [] as const,
    searchable: ["description"] as const,
    transitions: [] as const,
    numericFields: ["quantity", "unit_price", "discount_pct", "line_total"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  SalesOrder: {
    slug: "sales-orders",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["state", "account_id", "quote_id"] as const,
    sortable: [] as const,
    searchable: ["so_number", "currency"] as const,
    transitions: ["confirm", "fulfill", "invoice", "close", "cancel"] as const,
    numericFields: ["subtotal", "tax_total", "total"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  SalesOrderLine: {
    slug: "sales-order-lines",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["sales_order_id", "item_id"] as const,
    sortable: [] as const,
    searchable: ["description"] as const,
    transitions: [] as const,
    numericFields: ["quantity", "fulfilled_quantity", "unit_price", "line_total"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Shipment: {
    slug: "shipments",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["state", "sales_order_id", "warehouse_id"] as const,
    sortable: [] as const,
    searchable: ["shipment_number", "carrier", "tracking_number"] as const,
    transitions: ["pick", "pack", "ship", "deliver", "cancel"] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  StockLevel: {
    slug: "stock-levels",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["item_id", "warehouse_id", "quantity_on_hand", "quantity_reserved", "quantity_incoming", "bin_location"] as const,
    sortable: ["item_id", "warehouse_id", "quantity_on_hand", "quantity_reserved", "quantity_incoming", "bin_location"] as const,
    searchable: ["bin_location"] as const,
    transitions: [] as const,
    numericFields: ["quantity_on_hand", "quantity_reserved", "quantity_incoming"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  StockMovement: {
    slug: "stock-movements",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["created_at", "occurred_at", "movement_type", "item_id", "warehouse_id", "quantity", "lot_number", "expiry_date", "reference", "transfer_out_movement_id", "destination_warehouse_id", "responsible_employee_id", "witness_employee_id"] as const,
    sortable: ["created_at", "occurred_at", "movement_type", "item_id", "warehouse_id", "quantity", "lot_number", "expiry_date", "reference", "transfer_out_movement_id", "destination_warehouse_id"] as const,
    searchable: ["reference", "lot_number"] as const,
    transitions: [] as const,
    numericFields: ["quantity"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  TaxCode: {
    slug: "tax-codes",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: [] as const,
    sortable: [] as const,
    searchable: ["code", "name", "jurisdiction", "gl_account_code", "exemption_code", "eta_tax_subtype"] as const,
    transitions: [] as const,
    numericFields: ["rate_pct"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  TaxJurisdiction: {
    slug: "tax-jurisdictions",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: [] as const,
    sortable: [] as const,
    searchable: ["code", "name", "region", "registration_number", "filing_currency"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  TaxReturn: {
    slug: "tax-returns",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["state", "jurisdiction_id", "fiscal_period_id"] as const,
    sortable: [] as const,
    searchable: ["return_number", "currency", "filing_reference", "remittance_entry_number"] as const,
    transitions: ["mark_ready", "file", "mark_paid", "amend", "refile", "reverse_payment"] as const,
    numericFields: ["output_tax", "input_tax", "net_payable", "remittance_count"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  TaxRule: {
    slug: "tax-rules",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["jurisdiction_id", "tax_code_id"] as const,
    sortable: [] as const,
    searchable: ["name"] as const,
    transitions: [] as const,
    numericFields: ["rate_pct", "priority"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Timesheet: {
    slug: "timesheets",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["state", "employee_id", "project_id", "project_task_id"] as const,
    sortable: [] as const,
    searchable: ["notes"] as const,
    transitions: ["submit", "approve", "reject"] as const,
    numericFields: ["hours"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Vendor: {
    slug: "vendors",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["vendor_code", "name", "status", "payment_terms", "country"] as const,
    sortable: ["vendor_code", "name", "status", "payment_terms", "country"] as const,
    searchable: ["vendor_code", "name"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  Warehouse: {
    slug: "warehouses",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["code", "name", "warehouse_type", "custodian_employee_id", "city", "country", "status"] as const,
    sortable: ["code", "name", "warehouse_type", "custodian_employee_id", "city", "country", "status"] as const,
    searchable: ["code", "name", "city"] as const,
    transitions: [] as const,
    numericFields: [] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  WhtCertificate: {
    slug: "wht-certificates",
    legacySlug: null, // deprecated alias; never requested
    stateField: null,
    filterable: ["invoice_id", "account_id"] as const,
    sortable: [] as const,
    searchable: ["certificate_number", "certificate_ref", "currency"] as const,
    transitions: [] as const,
    numericFields: ["amount"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
  WorkOrder: {
    slug: "work-orders",
    legacySlug: null, // deprecated alias; never requested
    stateField: "state",
    filterable: ["state", "item_id", "bom_id", "warehouse_id"] as const,
    sortable: [] as const,
    searchable: ["wo_number"] as const,
    transitions: ["release", "start", "complete", "cancel"] as const,
    numericFields: ["quantity", "completed_quantity"] as const, // compared and sorted as numbers since the ERP's ADR-0333
  },
} as const;

export type ErpEntityName = keyof typeof ERP_ENTITY_META;

export const ERP_ENTITY_NAMES = ["Account", "AccountingBook", "Activity", "BankAccount", "BankStatementBalance", "BankStatementLine", "Bill", "BillLine", "BillOfMaterials", "BomLine", "Candidate", "Contact", "CostCenter", "Currency", "Department", "Employee", "EmployeePayComponent", "ExchangeRate", "Expense", "FiscalPeriod", "FiscalYear", "FixedAsset", "GoodsReceipt", "GratuitySettlement", "Interview", "InventoryOpeningBalance", "Invoice", "InvoiceLine", "Item", "JobApplication", "JobOpening", "JournalEntry", "JournalLine", "Lead", "LeaveRequest", "LedgerAccount", "MaintenanceOrder", "Opportunity", "PayComponent", "Payment", "PaymentBankLine", "PayrollProfile", "PayrollRun", "Payslip", "PayslipLine", "Position", "PriceList", "PriceListItem", "Project", "ProjectTask", "PurchaseOrder", "PurchaseOrderLine", "Quote", "QuoteLine", "SalesOrder", "SalesOrderLine", "Shipment", "StockLevel", "StockMovement", "TaxCode", "TaxJurisdiction", "TaxReturn", "TaxRule", "Timesheet", "Vendor", "Warehouse", "WhtCertificate", "WorkOrder"] as const;

/** Entities carrying a lifecycle, and the transitions each accepts. */
export type ErpTransition = {
  readonly Activity: "complete" | "cancel" | "reopen";
  readonly Bill: "approve" | "mark_overdue" | "mark_paid" | "void";
  readonly Candidate: "add_to_pool" | "remove_from_pool" | "mark_hired" | "anonymise";
  readonly Expense: "submit" | "approve" | "reimburse" | "reject";
  readonly FiscalPeriod: "start_close" | "close" | "reopen" | "lock";
  readonly FixedAsset: "send_to_maintenance" | "return_to_service" | "retire" | "dispose";
  readonly GratuitySettlement: "calculate" | "approve" | "reopen";
  readonly Invoice: "send" | "mark_overdue" | "mark_paid" | "void";
  readonly JobApplication: "begin_review" | "shortlist" | "schedule_interview" | "make_offer" | "hire" | "reject" | "move_to_pool";
  readonly JobOpening: "publish" | "pause" | "resume" | "close" | "reopen";
  readonly JournalEntry: "post" | "reverse";
  readonly Lead: "start_working" | "qualify" | "convert" | "disqualify";
  readonly LeaveRequest: "submit" | "approve" | "reject" | "cancel";
  readonly MaintenanceOrder: "schedule" | "start" | "complete" | "cancel";
  readonly Opportunity: "advance_to_qualification" | "advance_to_proposal" | "advance_to_negotiation" | "win" | "lose";
  readonly Payment: "submit" | "complete" | "fail" | "refund";
  readonly PayrollRun: "calculate" | "approve" | "reopen" | "post" | "pay" | "reverse";
  readonly Project: "activate" | "hold" | "resume" | "complete" | "cancel";
  readonly ProjectTask: "start" | "submit_review" | "complete" | "cancel";
  readonly PurchaseOrder: "submit" | "approve" | "receive" | "close" | "cancel";
  readonly Quote: "send" | "accept" | "reject" | "expire";
  readonly SalesOrder: "confirm" | "fulfill" | "invoice" | "close" | "cancel";
  readonly Shipment: "pick" | "pack" | "ship" | "deliver" | "cancel";
  readonly TaxReturn: "mark_ready" | "file" | "mark_paid" | "amend" | "refile" | "reverse_payment";
  readonly Timesheet: "submit" | "approve" | "reject";
  readonly WorkOrder: "release" | "start" | "complete" | "cancel";
};
