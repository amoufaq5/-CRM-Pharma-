/**
 * The default category → ERP account mapping, as a PROPOSAL (docs/ADR-0004).
 *
 * The owner's decision: one ERP expense account per category, from five accounts the ERP's starter
 * chart carries —
 *
 *   6210  Travel and accommodation
 *   6220  Meals and hospitality with healthcare professionals
 *   6230  Congresses and events
 *   6240  Promotional materials
 *   6250  Other sales and marketing expenses
 *
 * THESE ARE SUGGESTIONS AND NOTHING POSTS FROM THEM. 0006's rule stands: a claim posts to the code
 * snapshotted from `crm.expense_account_map` at submit, and a category with no mapping row refuses to
 * submit. What changes is that an administrator looking at an empty or incomplete map is OFFERED
 * these codes (`GET /v1/admin/expense-accounts` returns them as `suggestions`), and accepting one is
 * an ordinary `PUT /v1/admin/expense-accounts/:category` with a reason — the audited path (0061), the
 * same row a hand-typed code would write, editable and deactivatable afterwards. A tenant whose chart
 * differs simply types its own code; nothing here is consulted at posting time.
 *
 * WHY THE CRM VOCABULARY IS LISTED HERE. `crm_category` is free text (0006: the tenant's own
 * vocabulary, richer than the ERP's seven-value enum). The field app offers this list as the
 * standard categories, and an administrator can map any other category a tenant uses; one that is
 * not listed is proposed 6250, the "other" account, rather than guessed at.
 */

export interface DefaultAccount {
  readonly code: string;
  /** The ERP account's name, as the owner gave it — for the screen that proposes it. */
  readonly name: string;
}

export const DEFAULT_ERP_ACCOUNTS = {
  travel: { code: "6210", name: "Travel and accommodation" },
  hospitality: { code: "6220", name: "Meals and hospitality with healthcare professionals" },
  events: { code: "6230", name: "Congresses and events" },
  promotional: { code: "6240", name: "Promotional materials" },
  other: { code: "6250", name: "Other sales and marketing expenses" },
} as const satisfies Readonly<Record<string, DefaultAccount>>;

/**
 * The CRM's standard expense categories, in the order a form offers them, each with the default
 * account it is proposed against. Closest match first; anything a field force spends on that fits
 * none of the four specific accounts goes to 6250.
 */
export const STANDARD_EXPENSE_CATEGORIES = [
  { category: "travel", account: DEFAULT_ERP_ACCOUNTS.travel },
  { category: "accommodation", account: DEFAULT_ERP_ACCOUNTS.travel },
  { category: "mileage", account: DEFAULT_ERP_ACCOUNTS.travel },
  { category: "hcp_meal", account: DEFAULT_ERP_ACCOUNTS.hospitality },
  { category: "hospitality", account: DEFAULT_ERP_ACCOUNTS.hospitality },
  { category: "congress", account: DEFAULT_ERP_ACCOUNTS.events },
  { category: "event", account: DEFAULT_ERP_ACCOUNTS.events },
  { category: "promotional_material", account: DEFAULT_ERP_ACCOUNTS.promotional },
  { category: "other", account: DEFAULT_ERP_ACCOUNTS.other },
] as const;

export type StandardExpenseCategory = (typeof STANDARD_EXPENSE_CATEGORIES)[number]["category"];

/** The default account proposed for a category: its standard one, or 6250 for anything else. */
export function suggestedAccount(crmCategory: string): DefaultAccount {
  return (
    STANDARD_EXPENSE_CATEGORIES.find((c) => c.category === crmCategory)?.account ?? DEFAULT_ERP_ACCOUNTS.other
  );
}

export interface MappingSuggestion {
  readonly crm_category: string;
  readonly erp_ledger_account_code: string;
  readonly erp_account_name: string;
  /** `standard`: one of the CRM's standard categories; `claimed`: reps have claims in it. */
  readonly because: "standard" | "claimed";
}

/**
 * What to propose, given the map as it is and the categories reps have claimed in.
 *
 * Only for a category with NO mapping row at all. A category whose row exists — active or not — has
 * had a decision made about it: an active row is the tenant's own choice, and an inactive one was
 * switched off on purpose (with a reason in the log), so proposing a code for it would invite
 * somebody to undo that decision with one click.
 */
export function mappingSuggestions(
  existingCategories: readonly string[],
  claimedCategories: readonly string[],
): readonly MappingSuggestion[] {
  const has = new Set(existingCategories);
  const out: MappingSuggestion[] = [];
  const seen = new Set<string>();
  for (const category of claimedCategories) {
    if (has.has(category) || seen.has(category)) continue;
    seen.add(category);
    const account = suggestedAccount(category);
    out.push({ crm_category: category, erp_ledger_account_code: account.code, erp_account_name: account.name, because: "claimed" });
  }
  for (const { category, account } of STANDARD_EXPENSE_CATEGORIES) {
    if (has.has(category) || seen.has(category)) continue;
    seen.add(category);
    out.push({ crm_category: category, erp_ledger_account_code: account.code, erp_account_name: account.name, because: "standard" });
  }
  return out;
}
