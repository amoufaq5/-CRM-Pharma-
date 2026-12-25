import type { NotificationKind } from "./kinds.js";

/**
 * What every notice the server raises SAYS, in each language the app is in (docs/ADR-0027).
 *
 * The CRM's screens have been in English and Arabic since ADR-0006, and its push titles since then
 * too; the notification BODY was the one thing the server still wrote in English for everybody.
 * This module is where every body is written, once per language, and `raiseNotification` picks the
 * one the recipient reads (`crm.notice_locale`: their own choice, else the company's, else English).
 *
 * The map is TOTAL over `NotificationKind` and over `NOTICE_LOCALES`: a kind added without its
 * text, or a language without a sentence for some kind, is a compile error rather than a notice
 * that silently falls back to English. Each kind's parameters are typed, so a caller hands over the
 * facts and this module decides the words; `notice-text.test.ts` renders every kind in every
 * language and checks that each says the same facts.
 *
 * WHAT IS NOT TRANSLATED, deliberately: what somebody else wrote (a reason a manager typed, the
 * ERP's refusal text, a doctor's or a lot's name, a licence number) is quoted as it was written. A
 * translation of a refusal reason would be the CRM putting words in the ERP's mouth.
 *
 * The English sentences are the ones the server wrote before this change, word for word, so a
 * reader, a webhook consumer or a test that knew them still sees them.
 */

export const NOTICE_LOCALES = ["en", "ar"] as const;
export type NoticeLocale = (typeof NOTICE_LOCALES)[number];

export function isNoticeLocale(v: unknown): v is NoticeLocale {
  return typeof v === "string" && (NOTICE_LOCALES as readonly string[]).includes(v);
}

export interface NoticeCopy {
  readonly subject: string;
  readonly body: string;
}

/** A notice rendered in every language, ready for `raiseNotification` to pick one. */
export interface NoticeText {
  readonly kind: NotificationKind;
  readonly copies: Readonly<Record<NoticeLocale, NoticeCopy>>;
  /**
   * The facts the copies were rendered from, stored with the notice (`crm.notification.text_params`,
   * docs/ADR-0029) so the inbox can render it again in the language its reader reads today.
   */
  readonly params: Readonly<Record<string, unknown>>;
}

// ---- shared vocabulary ------------------------------------------------------------------------

/** "a, b and c" / "a وb وc" — a list read as a sentence. */
function listEn(items: readonly string[]): string {
  return items.join(", ");
}
function listAr(items: readonly string[]): string {
  return items.join("، ");
}

export type MarketingStep = "manager" | "marketing";
const MARKETING_STEP_AR: Readonly<Record<MarketingStep, string>> = { manager: "مدير المندوب", marketing: "التسويق" };

export type MarketingRequestType =
  | "congress_sponsorship"
  | "cme_meeting"
  | "speaker_programme"
  | "materials"
  | "extra_samples"
  | "other";
const REQUEST_TYPE_AR: Readonly<Record<MarketingRequestType, string>> = {
  congress_sponsorship: "رعاية مؤتمر أو ندوة",
  cme_meeting: "اجتماع تعليم طبي مستمر أو اجتماع طبي",
  speaker_programme: "برنامج متحدثين",
  materials: "مواد ترويجية أو تثقيفية",
  extra_samples: "عينات إضافية",
  other: "أخرى",
};

export type DisputeKind = "short" | "damaged" | "wrong_lot" | "wrong_expiry" | "wrong_serials";
const DISPUTE_AR: Readonly<Record<DisputeKind, string>> = {
  short: "عبوات أقل مما صُرف",
  damaged: "عبوات تالفة",
  wrong_lot: "وصول تشغيلة مختلفة",
  wrong_expiry: "تاريخ انتهاء مختلف على العبوات",
  wrong_serials: "أرقام تسلسلية مختلفة على العبوات",
};

export type CountApproverStanding = "supervisor" | "escalated" | "administrator" | "delegate";
const COUNT_STANDING_AR: Readonly<Record<CountApproverStanding, string>> = {
  supervisor: "مشرف",
  escalated: "مُصعَّد إليك",
  administrator: "مسؤول إداري",
  delegate: "مفوَّض",
};

/** The reconciliation's finding kinds, in the words the samples screen uses for them. */
export type ReconciliationFindingKind =
  | "balance_differs"
  | "issue_unconfirmed"
  | "issue_awaiting_lot"
  | "issue_disputed"
  | "issue_unpaired"
  | "erp_refused_stock_insufficient"
  | "erp_refused_stock_movement"
  | "declared_receipt"
  | "disbursement_differs"
  | "destruction_differs"
  | "write_off_differs"
  | "count_adjustment_differs"
  | "count_adjustment_not_delivered"
  | "exit_not_mirrored"
  | "location_disagrees"
  | "tracking_disagrees";
const FINDING_AR: Readonly<Record<ReconciliationFindingKind, string>> = {
  balance_differs: "الأرصدة مختلفة",
  issue_unconfirmed: "صرف غير مؤكَّد",
  issue_awaiting_lot: "تشغيلة غير محدَّدة",
  issue_disputed: "خلاف لم يُسوَّ",
  issue_unpaired: "لم يُعثر على شقّ المستودع",
  erp_refused_stock_insufficient: "رفض نظام تخطيط الموارد: المخزون غير كافٍ",
  erp_refused_stock_movement: "رفض نظام تخطيط الموارد حركة مخزون",
  declared_receipt: "استلام مُقرّ دون صرف من نظام تخطيط الموارد",
  disbursement_differs: "عمليات التسليم مختلفة",
  destruction_differs: "عمليات الإتلاف مختلفة",
  write_off_differs: "عمليات الشطب مختلفة",
  count_adjustment_differs: "تعديلات الجرد مختلفة",
  count_adjustment_not_delivered: "لم يصل تعديل جرد إلى نظام تخطيط الموارد",
  exit_not_mirrored: "لم تُرسل إلى نظام تخطيط الموارد",
  location_disagrees: "موقع المخزون مختلف",
  tracking_disagrees: "طريقة التتبّع مختلفة",
};

/** The steps of an expense in the ERP, as the expense package names them. */
export type ErpExpenseStepWord = "record" | "submit" | "approve";
const STEP_AR: Readonly<Record<ErpExpenseStepWord, string>> = { record: "التسجيل", submit: "الإرسال", approve: "الاعتماد" };

export type ErpStandingNoticeCase =
  | "queued_for_deletion"
  | "suspended"
  | "archived"
  | "deleted"
  | "presumed_erased"
  | "key_refused"
  | "released";

export type BandNoticeEventName = "moved_up" | "moved_up_in_free_month" | "over_trial_cap" | "needs_quote" | "move_up_not_configured";

function capEn(maxUsers: number | null): string {
  return maxUsers === null ? "a quoted plan" : `the ${String(maxUsers)}-user band`;
}
function capAr(maxUsers: number | null): string {
  return maxUsers === null ? "خطة بعرض سعر خاص" : `شريحة ${String(maxUsers)} مستخدم`;
}

/** One country's place in the disclosure reminder: when it is due, and whether its export is final. */
export interface DisclosureCountryDue {
  readonly country: string;
  readonly deadline: string;
}

// ---- the parameters each kind takes ------------------------------------------------------------

export interface NoticeParams {
  disposal_obligation_raised:
    | { readonly continuation: false; readonly lotNumber: string; readonly quantity: string; readonly expiryDate: string; readonly dueBy: string }
    | { readonly continuation: true; readonly lotNumber: string; readonly quantity: string; readonly discoveredOn: string; readonly dueBy: string };
  disposal_obligation_overdue: { readonly audience: "holder" | "supervisor"; readonly lotNumber: string; readonly dueBy: string };
  call_plan_submitted: { readonly repName: string; readonly cycleCode: string };
  call_plan_approved: { readonly cycleCode: string; readonly note: string | null };
  call_plan_returned: { readonly cycleCode: string; readonly note: string | null };
  sample_transfer_awaiting_acceptance: { readonly sender: string; readonly quantity: string; readonly lotNumber: string };
  sample_transfer_recalled: { readonly sender: string; readonly quantity: string; readonly lotNumber: string };
  erp_write_failed: { readonly audience: "rep" | "supervisor"; readonly operation: string; readonly entity: string; readonly reason: string };
  expense_post_blocked:
    | { readonly case: "dead_write"; readonly audience: "rep" | "supervisor"; readonly money: string; readonly incurredOn: string; readonly operation: string; readonly entity: string; readonly outboxId: string; readonly reason: string | null }
    | { readonly case: "unmapped_rep"; readonly audience: "rep" | "supervisor"; readonly money: string; readonly incurredOn: string }
    | { readonly case: "erp_refused"; readonly audience: "rep" | "supervisor"; readonly money: string; readonly incurredOn: string; readonly step: ErpExpenseStepWord; readonly secondPersonRequired: boolean; readonly outboxId: string; readonly reason: string | null }
    | { readonly case: "moved_in_erp"; readonly audience: "rep" | "supervisor"; readonly money: string; readonly incurredOn: string; readonly step: ErpExpenseStepWord; readonly state: string; readonly claimId: string; readonly outboxId: string };
  config_change_awaiting_approval: {
    readonly why: "can_decide" | "delegate" | "away" | "all_away" | "blocked";
    readonly proposedBy: string;
    readonly columns: readonly string[];
    readonly table: string;
    readonly reason: string;
    readonly role: string;
    readonly onBehalfOf: string | null;
    readonly backAt: string | null;
  };
  config_change_approval_overdue: {
    readonly proposedBy: string;
    readonly columns: readonly string[];
    readonly table: string;
    readonly reason: string;
    readonly role: string;
    readonly waitingDays: number;
  };
  referential_orphans_found: {
    readonly orphanCount: number;
    readonly checkedCount: number;
    readonly sourceTable: string;
    readonly sourceColumn: string;
    readonly snapshotTable: string;
    readonly erpEntity: string;
    readonly snapshotAgeMinutes: number | null;
    readonly examples: readonly string[];
  };
  sample_issue_awaiting_receipt: { readonly quantity: string; readonly lotNumber: string };
  sample_issue_disputed: { readonly repName: string; readonly dispute: DisputeKind; readonly quantity: string; readonly lotNumber: string | null; readonly receivedQuantity: string };
  sample_reconciliation_difference: {
    readonly repName: string;
    readonly findings: readonly { readonly kind: ReconciliationFindingKind; readonly detail: string; readonly itemId: string | null }[];
  };
  erp_tenant_standing_changed: { readonly case: ErpStandingNoticeCase; readonly erpStatus: string | null };
  billing_band_changed: {
    readonly event: BandNoticeEventName;
    readonly users: number;
    readonly fromMaxUsers: number | null;
    readonly toMaxUsers: number | null;
    readonly freeUntil: string | null;
  };
  expense_withdrawn: { readonly currency: string; readonly amount: string; readonly incurredOn: string; readonly reason: string };
  billing_trial_stuck: { readonly attempts: number; readonly reason: string };
  marketing_request_awaiting_decision: {
    readonly step: MarketingStep;
    readonly standing: "decider" | "delegate" | "away";
    readonly repName: string;
    readonly estimatedCost: string;
    readonly currency: string;
    readonly requestType: MarketingRequestType;
    readonly hcpName: string;
    readonly plannedOn: string;
    readonly onBehalfOf: string | null;
  };
  marketing_request_decided:
    | { readonly event: "approved"; readonly hcpName: string; readonly estimatedCost: string; readonly currency: string }
    | { readonly event: "refused"; readonly hcpName: string; readonly step: MarketingStep | null; readonly reason: string };
  sample_count_awaiting_approval: { readonly standing: CountApproverStanding; readonly lots: number };
  sample_count_adjustment_decided:
    | { readonly approved: true; readonly adjustments: number }
    | { readonly approved: false; readonly reason: string };
  hcp_licence_expiring: { readonly hcpName: string; readonly licenceNumber: string; readonly issuingAuthority: string; readonly validTo: string; readonly daysLeft: number };
  disclosure_deadline_approaching: DisclosureDeadlineParams;
  disclosure_deadline_passed: DisclosureDeadlineParams;
  place_link_redirected: { readonly doctor: string; readonly queuedPharmacyName: string; readonly pharmacyName: string; readonly reason: string };
  expense_claim_awaiting_decision: {
    readonly standing: "decider" | "delegate" | "away";
    readonly repName: string;
    readonly amount: string;
    readonly currency: string;
    readonly category: string;
    readonly incurredOn: string;
    readonly onBehalfOf: string | null;
  };
  marketing_deciders_all_away: {
    readonly step: MarketingStep;
    readonly repName: string;
    readonly estimatedCost: string;
    readonly currency: string;
    readonly requestType: MarketingRequestType;
    readonly hcpName: string;
    readonly plannedOn: string;
    readonly deciders: number;
    /** When the first of them is back, in their absence's own zone. */
    readonly backAt: string | null;
  };
}

export interface DisclosureDeadlineParams {
  readonly year: number;
  /** The deadline this notice is about; the countries named share it. */
  readonly deadline: string;
  /** Days to it, negative once passed. */
  readonly daysLeft: number;
  /** Countries due on this deadline that have no current final export yet. */
  readonly outstanding: readonly string[];
  /** Transfers not yet placed in a country or a category; counted here when this is their deadline. */
  readonly unplaced: number;
  /** Countries of the year whose export is already final. */
  readonly finalCountries: readonly string[];
  /**
   * The countries whose company-set (national) deadline this is. Empty when it is the EFPIA code's
   * own 30 June.
   */
  readonly nationalFor: readonly string[];
}

type Render<P> = Readonly<Record<NoticeLocale, (p: P) => NoticeCopy>>;

// ---- the texts ---------------------------------------------------------------------------------

function disclosureEn(p: DisclosureDeadlineParams, approaching: boolean): NoticeCopy {
  const missing: string[] = [];
  if (p.outstanding.length > 0) missing.push(`no final export yet for ${listEn(p.outstanding)}`);
  if (p.unplaced > 0) missing.push(`${String(p.unplaced)} transfer(s) cannot yet be placed in a country or a disclosure category`);
  const when = approaching
    ? `is due by ${p.deadline}, in ${String(p.daysLeft)} day(s)`
    : `was due by ${p.deadline} and is ${String(-p.daysLeft)} day(s) late`;
  const rule =
    p.nationalFor.length > 0
      ? `(the date your company set for ${listEn(p.nationalFor)})`
    : "(EFPIA Disclosure Code, Section 2.02: within six months of the year's end)";
  return {
    subject: approaching
      ? `The ${String(p.year)} transfers-of-value disclosure is due by ${p.deadline}`
      : `The ${String(p.year)} transfers-of-value disclosure is past its deadline`,
    body:
      `The disclosure of ${String(p.year)}'s transfers of value to healthcare professionals and organisations ${when} ` +
      `${rule}. Still to do: ${missing.join("; ")}. ` +
      (p.finalCountries.length > 0 ? `Final exports exist for ${listEn(p.finalCountries)}. ` : "") +
      "Prepare and approve them under Disclosure.",
  };
}

function disclosureAr(p: DisclosureDeadlineParams, approaching: boolean): NoticeCopy {
  const missing: string[] = [];
  if (p.outstanding.length > 0) missing.push(`لا يوجد تصدير نهائي بعد لـ ${listAr(p.outstanding)}`);
  if (p.unplaced > 0) missing.push(`${String(p.unplaced)} تحويل لا يمكن بعد تحديد بلده أو فئة الإفصاح عنه`);
  const when = approaching
    ? `موعده النهائي ${p.deadline}، بعد ${String(p.daysLeft)} يوم`
    : `كان موعده النهائي ${p.deadline} وقد تأخر ${String(-p.daysLeft)} يوم`;
  const rule =
    p.nationalFor.length > 0
      ? `(الموعد الذي حددته شركتك لـ ${listAr(p.nationalFor)})`
    : "(مدونة الإفصاح للاتحاد الأوروبي لصناعة الأدوية EFPIA، القسم 2.02: خلال ستة أشهر من نهاية السنة)";
  return {
    subject: approaching
      ? `إفصاح التحويلات ذات القيمة لسنة ${String(p.year)} مستحق بحلول ${p.deadline}`
      : `تجاوز إفصاح التحويلات ذات القيمة لسنة ${String(p.year)} موعده النهائي`,
    body:
      `إفصاح سنة ${String(p.year)} عن التحويلات ذات القيمة إلى الأطباء والمؤسسات الصحية ${when} ` +
      `${rule}. ما زال مطلوبًا: ${missing.join("؛ ")}. ` +
      (p.finalCountries.length > 0 ? `توجد تصديرات نهائية لـ ${listAr(p.finalCountries)}. ` : "") +
      "أعِدّها واعتمدها من قسم الإفصاح.",
  };
}

const configWhat = (p: { readonly columns: readonly string[] }): string => p.columns.join(", ");

export const NOTICE_TEXT: { readonly [K in NotificationKind]: Render<NoticeParams[K]> } = {
  disposal_obligation_raised: {
    en: (p) =>
      p.continuation
        ? {
            subject: `Expired stock back in your custody: lot ${p.lotNumber}`,
            body:
              `${p.quantity} unit(s) of lot ${p.lotNumber} are back on your ` +
              `balance. This is the same disposal you were told about on ` +
              `${p.discoveredOn} and the deadline has not moved: record a destruction ` +
              `or return it to a warehouse by ${p.dueBy}.`,
          }
        : {
            subject: `Expired stock to dispose of: lot ${p.lotNumber}`,
            body:
              `${p.quantity} unit(s) of lot ${p.lotNumber} expired on ` +
              `${p.expiryDate}. Record a destruction or return it to a warehouse by ` +
              `${p.dueBy}.`,
          },
    ar: (p) =>
      p.continuation
        ? {
            subject: `مخزون منتهي الصلاحية عاد إلى عهدتك: التشغيلة ${p.lotNumber}`,
            body:
              `عادت ${p.quantity} وحدة من التشغيلة ${p.lotNumber} إلى رصيدك. هذا هو التخلص نفسه الذي أُبلغت به في ` +
              `${p.discoveredOn} ولم يتغير الموعد النهائي: سجّل إتلافها أو أعِدها إلى مستودع بحلول ${p.dueBy}.`,
          }
        : {
            subject: `مخزون منتهي الصلاحية يجب التخلص منه: التشغيلة ${p.lotNumber}`,
            body:
              `انتهت صلاحية ${p.quantity} وحدة من التشغيلة ${p.lotNumber} في ${p.expiryDate}. ` +
              `سجّل إتلافها أو أعِدها إلى مستودع بحلول ${p.dueBy}.`,
          },
  },
  disposal_obligation_overdue: {
    en: (p) => ({
      subject: `OVERDUE: expired stock not disposed of (lot ${p.lotNumber})`,
      body:
        p.audience === "holder"
          ? `Lot ${p.lotNumber} was due to be disposed of by ${p.dueBy} and is still on your ` +
            `balance. Record a destruction or return it to a warehouse now.`
          : `Lot ${p.lotNumber} on a rep's balance was due for disposal by ${p.dueBy} and has ` + `not been actioned.`,
    }),
    ar: (p) => ({
      subject: `متأخر: مخزون منتهي الصلاحية لم يُتخلَّص منه (التشغيلة ${p.lotNumber})`,
      body:
        p.audience === "holder"
          ? `كان يجب التخلص من التشغيلة ${p.lotNumber} بحلول ${p.dueBy} وما زالت في رصيدك. سجّل إتلافها أو أعِدها إلى مستودع الآن.`
          : `كان يجب التخلص من التشغيلة ${p.lotNumber} في رصيد أحد المندوبين بحلول ${p.dueBy} ولم يُتخذ إجراء.`,
    }),
  },
  call_plan_submitted: {
    en: (p) => ({
      subject: `${p.repName} submitted a call plan for ${p.cycleCode}`,
      body:
        `${p.repName}'s call plan for cycle ${p.cycleCode} is waiting for approval. ` +
        `You cannot approve a plan you submitted yourself.`,
    }),
    ar: (p) => ({
      subject: `قدّم ${p.repName} خطة زيارات للدورة ${p.cycleCode}`,
      body: `خطة زيارات ${p.repName} للدورة ${p.cycleCode} بانتظار الموافقة. لا يمكنك الموافقة على خطة قدّمتها بنفسك.`,
    }),
  },
  call_plan_approved: {
    en: (p) => ({
      subject: `Your call plan for ${p.cycleCode} was approved`,
      body: `Your call plan for cycle ${p.cycleCode} was approved.` + (p.note !== null && p.note !== "" ? ` Note: ${p.note}` : ""),
    }),
    ar: (p) => ({
      subject: `تمت الموافقة على خطة زياراتك للدورة ${p.cycleCode}`,
      body: `تمت الموافقة على خطة زياراتك للدورة ${p.cycleCode}.` + (p.note !== null && p.note !== "" ? ` ملاحظة: ${p.note}` : ""),
    }),
  },
  call_plan_returned: {
    en: (p) => ({
      subject: `Your call plan for ${p.cycleCode} was sent back for rework`,
      body:
        `Your call plan for cycle ${p.cycleCode} was sent back for rework.` +
        (p.note !== null && p.note !== "" ? ` Note: ${p.note}` : "") +
        " It is editable again.",
    }),
    ar: (p) => ({
      subject: `أُعيدت إليك خطة زياراتك للدورة ${p.cycleCode} لإعادة العمل عليها`,
      body:
        `أُعيدت إليك خطة زياراتك للدورة ${p.cycleCode} لإعادة العمل عليها.` +
        (p.note !== null && p.note !== "" ? ` ملاحظة: ${p.note}` : "") +
        " يمكنك تعديلها من جديد.",
    }),
  },
  sample_transfer_awaiting_acceptance: {
    en: (p) => ({
      subject: `${p.sender} sent you ${p.quantity} of lot ${p.lotNumber}`,
      body:
        `${p.sender} transferred ${p.quantity} unit(s) of lot ${p.lotNumber} to you. ` +
        `It stays on their balance as in-transit until you accept it.`,
    }),
    ar: (p) => ({
      subject: `أرسل إليك ${p.sender} ${p.quantity} من التشغيلة ${p.lotNumber}`,
      body: `حوّل إليك ${p.sender} ${p.quantity} وحدة من التشغيلة ${p.lotNumber}. تبقى في رصيده على أنها قيد النقل حتى تقبلها.`,
    }),
  },
  sample_transfer_recalled: {
    en: (p) => ({
      subject: `${p.sender} took back ${p.quantity} of lot ${p.lotNumber}`,
      body:
        `${p.sender} recalled the ${p.quantity} unit(s) of lot ${p.lotNumber} that were on ` +
        `their way to you. Nothing is owed and nothing is outstanding; the material is back ` +
        `on their balance.`,
    }),
    ar: (p) => ({
      subject: `استردّ ${p.sender} ${p.quantity} من التشغيلة ${p.lotNumber}`,
      body:
        `استردّ ${p.sender} الوحدات الـ${p.quantity} من التشغيلة ${p.lotNumber} التي كانت في طريقها إليك. ` +
        `لا شيء مستحق ولا شيء معلّق؛ عادت المواد إلى رصيده.`,
    }),
  },
  erp_write_failed: {
    en: (p) => {
      const what = `${p.operation} ${p.entity}`;
      return p.audience === "rep"
        ? {
            subject: `Not recorded in the ERP: ${what}`,
            body:
              `A ${what} you made was refused by the ERP and will not be retried automatically. ` +
              `It is saved here, so nothing is lost — but the ERP does not have it. Reason: ${p.reason.slice(0, 300)}`,
          }
        : {
            subject: `A rep's ERP write failed permanently: ${what}`,
            body:
              `A ${what} from one of your reps was refused by the ERP and will not retry. ` +
              `Most causes are configuration on the ERP side; once fixed the write can be retried. ` +
              `Reason: ${p.reason.slice(0, 300)}`,
          };
    },
    ar: (p) => {
      const what = `${p.operation} ${p.entity}`;
      return p.audience === "rep"
        ? {
            subject: `لم يُسجَّل في نظام تخطيط الموارد: ${what}`,
            body:
              `رفض نظام تخطيط الموارد عملية (${what}) أجريتَها، ولن تُعاد محاولتها تلقائيًا. ` +
              `هي محفوظة هنا فلم يضع شيء، لكن نظام تخطيط الموارد لا يملكها. السبب: ${p.reason.slice(0, 300)}`,
          }
        : {
            subject: `فشلت نهائيًا كتابة أحد المندوبين في نظام تخطيط الموارد: ${what}`,
            body:
              `رفض نظام تخطيط الموارد عملية (${what}) لأحد مندوبيك ولن تُعاد محاولتها. ` +
              `معظم الأسباب إعدادات في جانب نظام تخطيط الموارد؛ وبعد إصلاحها يمكن إعادة المحاولة. السبب: ${p.reason.slice(0, 300)}`,
          };
    },
  },
  expense_post_blocked: {
    en: (p) => {
      switch (p.case) {
        case "dead_write": {
          const why = p.reason !== null ? ` Reason: ${p.reason.slice(0, 300)}` : "";
          return p.audience === "rep"
            ? {
                subject: `Approved expense still not sent to the ERP: ${p.money}`,
                body:
                  `Your ${p.money} claim from ${p.incurredOn} is approved and nothing is lost, but the ` +
                  `${p.operation} ${p.entity} it needs was refused by the ERP and will not be retried ` +
                  `on its own.${why} Your manager has been told. Once the write is retried the claim will ` +
                  `be sent automatically.`,
              }
            : {
                subject: `Reimbursement blocked by a dead ERP write (${p.money})`,
                body:
                  `An approved ${p.money} expense claim from ${p.incurredOn} cannot be posted: its ` +
                  `${p.operation} ${p.entity} is in crm.outbox as row ${p.outboxId} and the ERP ` +
                  `refused it permanently.${why} The claim stays approved, so it is not lost and no later ` +
                  `sweep will mark it sent. Fix the cause at the ERP, then retry the write ` +
                  `(POST /v1/erp-writes/${p.outboxId}/retry, or GET /v1/team/erp-writes/failed to find ` +
                  `it); the next sweep posts the claim with nobody pressing anything else.`,
              };
        }
        case "unmapped_rep":
          return p.audience === "rep"
            ? {
                subject: `Approved expense not yet sent to the ERP: ${p.money}`,
                body:
                  `Your ${p.money} claim from ${p.incurredOn} is approved and nothing is lost, but it ` +
                  `cannot be sent to the ERP yet: your profile is not linked to an ERP employee record. ` +
                  `Your manager has been told. It will be sent automatically once the link is made.`,
              }
            : {
                subject: `Reimbursement blocked: a rep has no ERP employee link (${p.money})`,
                body:
                  `An approved ${p.money} expense claim from ${p.incurredOn} cannot be posted because ` +
                  `the rep's crm.rep_profile row has no erp_employee_id. Reconcile it against the ERP's ` +
                  `Employee records (0003: employee_number is the join key); the next sweep will post the ` +
                  `claim without anyone pressing anything.`,
              };
        case "erp_refused": {
          const why = p.reason !== null ? ` Reason: ${p.reason.slice(0, 300)}` : "";
          const retry =
            `Retry the write (POST /v1/erp-writes/${p.outboxId}/retry) once it can succeed; the ` +
            `ERP then shows a fresh request to approve and the claim continues on its own.`;
          if (p.audience === "rep") {
            return p.secondPersonRequired
              ? {
                  subject: `Your expense needs a second approver in the ERP: ${p.money}`,
                  body:
                    `Your ${p.money} claim from ${p.incurredOn} reached the ERP, but its rules need a ` +
                    `different person to approve it than the one who created it there. Your manager has ` +
                    `been told; nothing is lost.`,
                }
              : {
                  subject: `Your expense was not approved in the ERP: ${p.money}`,
                  body:
                    `Your ${p.money} claim from ${p.incurredOn} reached the ERP, but the "${p.step}" step ` +
                    `was declined there.${why} Your manager has been told.`,
                };
          }
          return p.secondPersonRequired
            ? {
                subject: `Expense needs a second approver in the ERP (${p.money})`,
                body:
                  `The ERP refused the "${p.step}" step of a ${p.money} expense from ${p.incurredOn} under its ` +
                  `segregation of duties: the person who created the ERP record cannot also approve it. A ` +
                  `SECOND person in the ERP, with the approve permission on Expense, must approve it. ${retry}`,
              }
            : {
                subject: `Expense refused in the ERP (${p.money})`,
                body:
                  `A person in the ERP declined the "${p.step}" step of a ${p.money} expense from ` +
                  `${p.incurredOn}, so the claim is posted but cannot be reimbursed.${why} If the ` +
                  `decision was a mistake, ${retry.charAt(0).toLowerCase()}${retry.slice(1)}`,
              };
        }
        case "moved_in_erp":
          return p.audience === "rep"
            ? {
                subject: `Your expense was changed in the ERP: ${p.money}`,
                body:
                  `Your ${p.money} claim from ${p.incurredOn} reached the ERP, but somebody there set its record to ` +
                  `"${p.state}" by hand before the "${p.step}" step ran. Your manager has been told.`,
              }
            : {
                subject: `Expense changed by hand in the ERP (${p.money})`,
                body:
                  `The ERP record of a ${p.money} expense from ${p.incurredOn} was set to "${p.state}" by somebody in the ` +
                  `ERP, outside the CRM, so the CRM's "${p.step}" step can never run against it and retrying will not help. ` +
                  `If that was the right decision, withdraw the claim in the CRM (POST /v1/expenses/${p.claimId}/withdraw). ` +
                  `If it was a mistake, put the record right in the ERP first, then retry the write ` +
                  `(POST /v1/erp-writes/${p.outboxId}/retry).`,
              };
      }
    },
    ar: (p) => {
      switch (p.case) {
        case "dead_write": {
          const why = p.reason !== null ? ` السبب: ${p.reason.slice(0, 300)}` : "";
          return p.audience === "rep"
            ? {
                subject: `مصروف معتمد لم يُرسل بعد إلى نظام تخطيط الموارد: ${p.money}`,
                body:
                  `مطالبتك بمبلغ ${p.money} بتاريخ ${p.incurredOn} معتمدة ولم يضع شيء، لكن عملية (${p.operation} ${p.entity}) ` +
                  `التي تحتاجها رفضها نظام تخطيط الموارد ولن تُعاد محاولتها تلقائيًا.${why} أُبلغ مديرك. ` +
                  `بعد إعادة محاولة الكتابة ستُرسل المطالبة تلقائيًا.`,
              }
            : {
                subject: `استرداد مصروف متوقف بسبب كتابة متوقفة في نظام تخطيط الموارد (${p.money})`,
                body:
                  `لا يمكن ترحيل مطالبة مصروفات معتمدة بمبلغ ${p.money} بتاريخ ${p.incurredOn}: عملية (${p.operation} ${p.entity}) ` +
                  `الخاصة بها في crm.outbox بالصف ${p.outboxId} ورفضها نظام تخطيط الموارد نهائيًا.${why} تبقى المطالبة معتمدة، ` +
                  `فلم تضع ولن يعلّمها أي مسح لاحق على أنها أُرسلت. أصلح السبب في نظام تخطيط الموارد ثم أعد محاولة الكتابة ` +
                  `(POST /v1/erp-writes/${p.outboxId}/retry، أو GET /v1/team/erp-writes/failed للعثور عليها)؛ ` +
                  `ويُرحّل المسح التالي المطالبة دون أي إجراء آخر.`,
              };
        }
        case "unmapped_rep":
          return p.audience === "rep"
            ? {
                subject: `مصروف معتمد لم يُرسل بعد إلى نظام تخطيط الموارد: ${p.money}`,
                body:
                  `مطالبتك بمبلغ ${p.money} بتاريخ ${p.incurredOn} معتمدة ولم يضع شيء، لكن لا يمكن إرسالها إلى نظام تخطيط الموارد بعد: ` +
                  `ملفك غير مرتبط بسجل موظف في نظام تخطيط الموارد. أُبلغ مديرك. ستُرسل تلقائيًا بعد إنشاء الربط.`,
              }
            : {
                subject: `استرداد مصروف متوقف: مندوب بلا ربط بموظف في نظام تخطيط الموارد (${p.money})`,
                body:
                  `لا يمكن ترحيل مطالبة مصروفات معتمدة بمبلغ ${p.money} بتاريخ ${p.incurredOn} لأن صف المندوب في crm.rep_profile ` +
                  `بلا erp_employee_id. طابِقه مع سجلات الموظفين في نظام تخطيط الموارد (0003: employee_number هو مفتاح الربط)؛ ` +
                  `ويُرحّل المسح التالي المطالبة دون أي إجراء من أحد.`,
              };
        case "erp_refused": {
          const why = p.reason !== null ? ` السبب: ${p.reason.slice(0, 300)}` : "";
          const step = STEP_AR[p.step];
          const retry =
            `أعد محاولة الكتابة (POST /v1/erp-writes/${p.outboxId}/retry) حين يمكن أن تنجح؛ ` +
            `فيعرض نظام تخطيط الموارد طلب اعتماد جديدًا وتكمل المطالبة وحدها.`;
          if (p.audience === "rep") {
            return p.secondPersonRequired
              ? {
                  subject: `مصروفك يحتاج إلى معتمد ثانٍ في نظام تخطيط الموارد: ${p.money}`,
                  body:
                    `وصلت مطالبتك بمبلغ ${p.money} بتاريخ ${p.incurredOn} إلى نظام تخطيط الموارد، لكن قواعده تتطلب أن يعتمدها ` +
                    `شخص غير الذي أنشأها هناك. أُبلغ مديرك؛ ولم يضع شيء.`,
                }
              : {
                  subject: `لم يُعتمد مصروفك في نظام تخطيط الموارد: ${p.money}`,
                  body:
                    `وصلت مطالبتك بمبلغ ${p.money} بتاريخ ${p.incurredOn} إلى نظام تخطيط الموارد، لكن خطوة «${step}» ` +
                    `رُفضت هناك.${why} أُبلغ مديرك.`,
                };
          }
          return p.secondPersonRequired
            ? {
                subject: `مصروف يحتاج إلى معتمد ثانٍ في نظام تخطيط الموارد (${p.money})`,
                body:
                  `رفض نظام تخطيط الموارد خطوة «${step}» لمصروف بمبلغ ${p.money} بتاريخ ${p.incurredOn} بموجب فصل المهام: ` +
                  `من أنشأ السجل في نظام تخطيط الموارد لا يمكنه اعتماده أيضًا. يجب أن يعتمده شخص ثانٍ في نظام تخطيط الموارد ` +
                  `لديه صلاحية الاعتماد على Expense. ${retry}`,
              }
            : {
                subject: `رُفض مصروف في نظام تخطيط الموارد (${p.money})`,
                body:
                  `رفض شخص في نظام تخطيط الموارد خطوة «${step}» لمصروف بمبلغ ${p.money} بتاريخ ${p.incurredOn}، ` +
                  `فالمطالبة مرحّلة لكن لا يمكن استردادها.${why} إن كان القرار خطأً: ${retry}`,
              };
        }
        case "moved_in_erp": {
          const step = STEP_AR[p.step];
          return p.audience === "rep"
            ? {
                subject: `غُيّر مصروفك في نظام تخطيط الموارد: ${p.money}`,
                body:
                  `وصلت مطالبتك بمبلغ ${p.money} بتاريخ ${p.incurredOn} إلى نظام تخطيط الموارد، لكن شخصًا هناك غيّر حالة سجلها يدويًا ` +
                  `إلى «${p.state}» قبل تنفيذ خطوة «${step}». أُبلغ مديرك.`,
              }
            : {
                subject: `غُيّر مصروف يدويًا في نظام تخطيط الموارد (${p.money})`,
                body:
                  `غيّر شخص في نظام تخطيط الموارد، خارج نظام إدارة علاقات العملاء، حالة سجل مصروف بمبلغ ${p.money} بتاريخ ${p.incurredOn} ` +
                  `إلى «${p.state}»، فلن تُنفَّذ خطوة «${step}» عليه أبدًا ولن تفيد إعادة المحاولة. ` +
                  `إن كان ذلك هو القرار الصحيح فاسحب المطالبة في نظام إدارة علاقات العملاء (POST /v1/expenses/${p.claimId}/withdraw). ` +
                  `وإن كان خطأً فأصلح السجل في نظام تخطيط الموارد أولًا ثم أعد محاولة الكتابة (POST /v1/erp-writes/${p.outboxId}/retry).`,
              };
        }
      }
    },
  },
  config_change_awaiting_approval: {
    en: (p) => {
      const what = configWhat(p);
      switch (p.why) {
        case "all_away":
          return {
            subject: `A change to ${what} waits: everybody who can approve it is away`,
            body:
              `${p.proposedBy} asked to change ${what} on ${p.table} — ` +
              `"${p.reason}". Every other holder of the ${p.role} grant is recorded as away` +
              (p.backAt === null ? "" : ` (the first is back at ${p.backAt})`) +
              `, so nobody is expected to decide it until then. They can still approve it if they choose. ` +
              `Granting ${p.role} to somebody who is here, or a holder cancelling their absence, is what ` +
              `moves it sooner.`,
          };
        case "delegate":
          return {
            subject: `${p.proposedBy} needs a second signature on ${what}`,
            body:
              `${p.proposedBy} asked to change ${what} on ${p.table} — ` +
              `"${p.reason}". ${p.onBehalfOf ?? "A colleague"} is away and named you ` +
              `for their four-eyes approvals; you hold the ${p.role} grant, so you can approve or reject it.`,
          };
        case "away":
          return {
            subject: `${p.proposedBy} needs a second signature on ${what}`,
            body:
              `${p.proposedBy} asked to change ${what} on ${p.table} — ` +
              `"${p.reason}". You are recorded as away, and so is every other holder of the ` +
              `${p.role} grant, so it waits for one of you. You cannot approve your own.`,
          };
        case "can_decide":
          return {
            subject: `${p.proposedBy} needs a second signature on ${what}`,
            body:
              `${p.proposedBy} asked to change ${what} on ${p.table} — ` +
              `"${p.reason}". It takes two people, so it cannot happen until you or ` +
              `another holder of the ${p.role} grant approves it. You cannot approve your own.`,
          };
        case "blocked":
          return {
            subject: `A change to ${what} is stuck: nobody can approve it`,
            body:
              `${p.proposedBy} asked to change ${what} on ${p.table} — ` +
              `"${p.reason}". It takes two different people and there is nobody else in ` +
              `this tenant holding the ${p.role} grant, so it cannot be approved by anyone. ` +
              `Granting ${p.role} to a second rep is what unblocks it, and that is yours to do.`,
          };
      }
    },
    ar: (p) => {
      const what = configWhat(p);
      const asked = `طلب ${p.proposedBy} تغيير ${what} في ${p.table} — «${p.reason}».`;
      switch (p.why) {
        case "all_away":
          return {
            subject: `تغيير ${what} ينتظر: كل من يستطيع اعتماده غائب`,
            body:
              `${asked} كل من يحمل صلاحية ${p.role} غيرك مسجَّل غائبًا` +
              (p.backAt === null ? "" : ` (أولهم يعود في ${p.backAt})`) +
              `، فلا يُتوقع أن يقرّره أحد حتى ذلك الحين. ما زال بإمكانهم اعتماده إن شاؤوا. ` +
              `منح صلاحية ${p.role} لشخص حاضر، أو إلغاء أحد حامليها غيابه، هو ما يعجّل به.`,
          };
        case "delegate":
          return {
            subject: `يحتاج ${p.proposedBy} إلى توقيع ثانٍ على ${what}`,
            body:
              `${asked} ${p.onBehalfOf ?? "أحد الزملاء"} غائب وسمّاك لاعتماداته التي تتطلب شخصين؛ ` +
              `وأنت تحمل صلاحية ${p.role}، فيمكنك اعتماده أو رفضه.`,
          };
        case "away":
          return {
            subject: `يحتاج ${p.proposedBy} إلى توقيع ثانٍ على ${what}`,
            body:
              `${asked} أنت مسجَّل غائبًا، وكذلك كل من يحمل صلاحية ${p.role}، فهو ينتظر أحدكم. ` +
              `لا يمكنك اعتماد طلبك أنت.`,
          };
        case "can_decide":
          return {
            subject: `يحتاج ${p.proposedBy} إلى توقيع ثانٍ على ${what}`,
            body:
              `${asked} يتطلب شخصين، فلا يتم حتى تعتمده أنت أو حامل آخر لصلاحية ${p.role}. ` +
              `لا يمكنك اعتماد طلبك أنت.`,
          };
        case "blocked":
          return {
            subject: `تغيير ${what} متوقف: لا أحد يستطيع اعتماده`,
            body:
              `${asked} يتطلب شخصين مختلفين ولا يوجد في هذه الشركة أحد غيره يحمل صلاحية ${p.role}، ` +
              `فلا يستطيع أحد اعتماده. منح صلاحية ${p.role} لمندوب ثانٍ هو ما يفكّه، وهذا من صلاحيتك.`,
          };
      }
    },
  },
  config_change_approval_overdue: {
    en: (p) => {
      const what = configWhat(p);
      return {
        subject: `Overdue: ${what} has been waiting ${String(p.waitingDays)} day(s) for a second signature`,
        body:
          `${p.proposedBy} asked to change ${what} on ${p.table} ` +
          `${String(p.waitingDays)} day(s) ago — "${p.reason}" — and it is past the date it ` +
          `should have been decided by. It takes a second holder of the ${p.role} grant to ` +
          `approve or reject it, and nothing happens until somebody does. This is the only ` +
          `reminder: nobody will be told again.`,
      };
    },
    ar: (p) => {
      const what = configWhat(p);
      return {
        subject: `متأخر: ${what} ينتظر توقيعًا ثانيًا منذ ${String(p.waitingDays)} يوم`,
        body:
          `طلب ${p.proposedBy} تغيير ${what} في ${p.table} قبل ${String(p.waitingDays)} يوم — «${p.reason}» — ` +
          `وقد تجاوز التاريخ الذي كان يجب أن يُقرَّر فيه. يتطلب حاملًا ثانيًا لصلاحية ${p.role} ليعتمده أو يرفضه، ` +
          `ولا يحدث شيء حتى يفعل أحد ذلك. هذا هو التذكير الوحيد: لن يُبلَّغ أحد مرة أخرى.`,
      };
    },
  },
  referential_orphans_found: {
    en: (p) => {
      const where = `${p.sourceTable}.${p.sourceColumn}`;
      const age = p.snapshotAgeMinutes === null ? "of unknown age" : `last refreshed ${String(p.snapshotAgeMinutes)} minute(s) ago`;
      return {
        subject: `${String(p.orphanCount)} row(s) in ${where} name a missing ${p.erpEntity}`,
        body:
          `The nightly integrity check found ${String(p.orphanCount)} of ${String(p.checkedCount)} ` +
          `row(s) in crm.${p.sourceTable} whose ${p.sourceColumn} is not in ` +
          `crm.${p.snapshotTable}, which was ${age}. That is one of two things, and both ` +
          `need somebody to look: the ERP deleted a ${p.erpEntity} and nothing told us, or a ` +
          `write got past the validation that should have refused it. Examples: ` +
          `${p.examples.slice(0, 5).join(", ")}. ` +
          `This is the only notice for this reference — a later check that comes back clean closes it.`,
      };
    },
    ar: (p) => {
      const where = `${p.sourceTable}.${p.sourceColumn}`;
      const age = p.snapshotAgeMinutes === null ? "ولا يُعرف عمرها" : `وآخر تحديث لها قبل ${String(p.snapshotAgeMinutes)} دقيقة`;
      return {
        subject: `${String(p.orphanCount)} صف في ${where} يشير إلى ${p.erpEntity} مفقود`,
        body:
          `وجد فحص السلامة الليلي ${String(p.orphanCount)} من ${String(p.checkedCount)} صف في crm.${p.sourceTable} ` +
          `قيمة ${p.sourceColumn} فيه غير موجودة في crm.${p.snapshotTable}، ${age}. هذا أحد أمرين، وكلاهما يحتاج إلى ` +
          `من ينظر فيه: حذف نظام تخطيط الموارد ${p.erpEntity} ولم يُبلغنا أحد، أو تجاوزت كتابةٌ التحقق الذي كان يجب أن يرفضها. ` +
          `أمثلة: ${p.examples.slice(0, 5).join("، ")}. ` +
          `هذا هو الإشعار الوحيد لهذا المرجع — وفحص لاحق نظيف يغلقه.`,
      };
    },
  },
  sample_issue_awaiting_receipt: {
    en: (p) => ({
      subject: `The warehouse issued you ${p.quantity} of lot ${p.lotNumber}`,
      body:
        `The warehouse issued ${p.quantity} unit(s) of lot ${p.lotNumber} to you in the ERP. ` +
        `Confirm it when it arrives, or report what differs. Until then none of it can be handed out.`,
    }),
    ar: (p) => ({
      subject: `صرف لك المستودع ${p.quantity} من التشغيلة ${p.lotNumber}`,
      body:
        `صرف لك المستودع ${p.quantity} وحدة من التشغيلة ${p.lotNumber} في نظام تخطيط الموارد. ` +
        `أكّد استلامها عند وصولها أو أبلغ بما يختلف. حتى ذلك الحين لا يمكن تسليم أي منها.`,
    }),
  },
  sample_issue_disputed: {
    en: (p) => ({
      subject: `${p.repName} reported a difference in a sample delivery`,
      body:
        `${p.repName} reported ${p.dispute.replace("_", " ")} on ${p.quantity} unit(s) of lot ` +
        `${p.lotNumber ?? "(unnamed)"}: ${p.receivedQuantity} received. ` +
        `None of it can be handed out until you resolve it.`,
    }),
    ar: (p) => ({
      subject: `أبلغ ${p.repName} عن اختلاف في توريد عينات`,
      body:
        `أبلغ ${p.repName} عن «${DISPUTE_AR[p.dispute]}» في ${p.quantity} وحدة من التشغيلة ` +
        `${p.lotNumber ?? "(غير مسمّاة)"}: استُلم ${p.receivedQuantity}. ` +
        `لا يمكن تسليم أي منها حتى تسوّي الأمر.`,
    }),
  },
  sample_reconciliation_difference: {
    en: (p) => ({
      subject: `${p.repName}'s samples disagree with the ERP in ${String(p.findings.length)} way(s)`,
      body: p.findings.map((f) => `• ${f.detail}`).join("\n").slice(0, 2000),
    }),
    // The English lines are the reconciliation's own sentences; the Arabic names each finding in the
    // words the samples screen uses, with its item, and sends the reader there for the figures.
    ar: (p) => ({
      subject: `عينات ${p.repName} لا تتفق مع نظام تخطيط الموارد في ${String(p.findings.length)} موضع`,
      body: (
        p.findings.map((f) => `• ${FINDING_AR[f.kind]}` + (f.itemId === null ? "" : ` (الصنف ${f.itemId})`)).join("\n") +
        "\nالأرقام والتفاصيل في شاشة مطابقة العينات."
      ).slice(0, 2000),
    }),
  },
  erp_tenant_standing_changed: {
    en: (p) => {
      switch (p.case) {
        case "queued_for_deletion":
          return {
            subject: "The ERP has queued this workspace for deletion",
            body:
              "The ERP refuses every change to this workspace because a deletion of it has been verified there. " +
              "The CRM is holding its queued ERP writes instead of sending them; they will be delivered only if the " +
              "deletion is rejected in the ERP. If the deletion is intended, nothing more is needed here.",
          };
        case "suspended":
        case "archived":
          return {
            subject: `The ERP has ${p.case} this workspace`,
            body:
              `The ERP reports this workspace as ${p.erpStatus ?? "blocked"} and refuses changes to it. The CRM is holding ` +
              "its queued ERP writes and will send them once the ERP accepts writes again; nothing is lost. Ask the ERP " +
              "administrator to reactivate the workspace if this is not intended.",
          };
        case "deleted":
          return {
            subject: "The ERP reports this workspace as deleted",
            body:
              "The ERP refuses every request for this workspace because it has been deleted there. The CRM has stopped " +
              "sending ERP writes for it. Stopping the CRM's own processing of the workspace needs the ERP's deletion " +
              "receipt, which the CRM's agent cannot read; an operator must confirm the deletion.",
          };
        case "presumed_erased":
          return {
            subject: "The ERP appears to have erased this workspace",
            body:
              "The ERP first queued this workspace for deletion and now no longer accepts the CRM's agent key, which is " +
              "what an erasure in the ERP does. The CRM has stopped sending ERP writes. This is presumed, not proven: a " +
              "revoked key looks the same. An operator must confirm in the ERP before the CRM's own data is touched.",
          };
        case "key_refused":
          return {
            subject: "The ERP no longer accepts the CRM's agent key",
            body:
              "The ERP answers 401 to the CRM's agent key for this workspace: the agent may have been suspended, revoked " +
              "or its token rotated. The CRM is holding its queued ERP writes. Load a working key (see the ERP " +
              "credential section of the deployment guide) and the queue is released within minutes.",
          };
        case "released":
          return {
            subject: "The ERP accepts this workspace's writes again",
            body: "The ERP accepts writes for this workspace again. The CRM has released the ERP writes it was holding.",
          };
      }
    },
    ar: (p) => {
      switch (p.case) {
        case "queued_for_deletion":
          return {
            subject: "وضع نظام تخطيط الموارد مساحة العمل هذه في قائمة الحذف",
            body:
              "يرفض نظام تخطيط الموارد كل تغيير على مساحة العمل هذه لأن حذفها تم التحقق منه هناك. " +
              "يحتفظ نظام إدارة علاقات العملاء بكتاباته المنتظرة إلى نظام تخطيط الموارد بدل إرسالها؛ ولن تُسلَّم إلا إذا رُفض " +
              "الحذف في نظام تخطيط الموارد. إن كان الحذف مقصودًا فلا حاجة إلى شيء آخر هنا.",
          };
        case "suspended":
        case "archived":
          return {
            subject: p.case === "archived" ? "أرشف نظام تخطيط الموارد مساحة العمل هذه" : "علّق نظام تخطيط الموارد مساحة العمل هذه",
            body:
              `يُبلغ نظام تخطيط الموارد أن مساحة العمل هذه ${p.erpStatus === "suspended" ? "معلّقة" : p.erpStatus === "archived" ? "مؤرشفة" : (p.erpStatus ?? "محظورة")} ويرفض تغييرها. يحتفظ نظام إدارة علاقات العملاء ` +
              "بكتاباته المنتظرة وسيرسلها حين يقبل نظام تخطيط الموارد الكتابة من جديد؛ ولم يضع شيء. اطلب من مسؤول نظام تخطيط الموارد " +
              "إعادة تفعيل مساحة العمل إن لم يكن ذلك مقصودًا.",
          };
        case "deleted":
          return {
            subject: "يُبلغ نظام تخطيط الموارد أن مساحة العمل هذه حُذفت",
            body:
              "يرفض نظام تخطيط الموارد كل طلب لمساحة العمل هذه لأنها حُذفت هناك. توقف نظام إدارة علاقات العملاء عن إرسال كتاباته إليه. " +
              "إيقاف معالجة نظام إدارة علاقات العملاء نفسه لمساحة العمل يتطلب إيصال الحذف من نظام تخطيط الموارد، ووكيل النظام لا يستطيع " +
              "قراءته؛ فيجب أن يؤكد مشغّل الحذف.",
          };
        case "presumed_erased":
          return {
            subject: "يبدو أن نظام تخطيط الموارد محا مساحة العمل هذه",
            body:
              "وضع نظام تخطيط الموارد مساحة العمل هذه أولًا في قائمة الحذف، وهو الآن لا يقبل مفتاح وكيل نظام إدارة علاقات العملاء، " +
              "وهذا ما يفعله المحو في نظام تخطيط الموارد. توقف إرسال الكتابات إليه. هذا افتراض لا إثبات: فالمفتاح الملغى يبدو مثله. " +
              "يجب أن يتأكد مشغّل في نظام تخطيط الموارد قبل المساس ببيانات نظام إدارة علاقات العملاء نفسه.",
          };
        case "key_refused":
          return {
            subject: "لم يعد نظام تخطيط الموارد يقبل مفتاح وكيل نظام إدارة علاقات العملاء",
            body:
              "يجيب نظام تخطيط الموارد بالرمز 401 على مفتاح الوكيل لمساحة العمل هذه: ربما عُلّق الوكيل أو أُلغي أو دُوّر رمزه. " +
              "يحتفظ نظام إدارة علاقات العملاء بكتاباته المنتظرة. حمّل مفتاحًا صالحًا (انظر قسم بيانات اعتماد نظام تخطيط الموارد في " +
              "دليل النشر) فتُطلق القائمة خلال دقائق.",
          };
        case "released":
          return {
            subject: "عاد نظام تخطيط الموارد يقبل كتابات مساحة العمل هذه",
            body: "يقبل نظام تخطيط الموارد الكتابة لمساحة العمل هذه من جديد. أطلق نظام إدارة علاقات العملاء الكتابات التي كان يحتفظ بها.",
          };
      }
    },
  },
  billing_band_changed: {
    en: (p) => {
      switch (p.event) {
        case "moved_up":
          return {
            subject: `The CRM plan moved up to ${capEn(p.toMaxUsers)}`,
            body:
              `${String(p.users)} people can now sign in to the CRM, more than ${capEn(p.fromMaxUsers)} covers, so the plan moved to ` +
              `${capEn(p.toMaxUsers)} at once. The difference for the rest of this billing period is invoiced now. Nobody was refused. ` +
              `If you disable logins, the plan moves back down at renewal.`,
          };
        case "moved_up_in_free_month":
          return {
            subject: `The CRM plan moved up to ${capEn(p.toMaxUsers)}`,
            body:
              `${String(p.users)} people can now sign in to the CRM, more than ${capEn(p.fromMaxUsers)} covers, so the plan moved to ` +
              `${capEn(p.toMaxUsers)} at once. Your first CRM month is free${p.freeUntil !== null ? ` until ${p.freeUntil.slice(0, 10)}` : ""}, ` +
              `so nothing is charged for the move now; when the free month ends, the rest of the billing period is invoiced at ` +
              `${capEn(p.toMaxUsers)}. Nobody was refused.`,
          };
        case "over_trial_cap":
          return {
            subject: "The CRM trial covers 10 users",
            body:
              `${String(p.users)} people can now sign in to the CRM and the trial covers ${capEn(p.fromMaxUsers)}. Nobody was refused. ` +
              `The plan moves to ${capEn(p.toMaxUsers)} when the trial ends and a card is on file.`,
          };
        case "needs_quote":
          return {
            subject: "The CRM needs a quoted plan",
            body:
              `${String(p.users)} people can now sign in to the CRM, more than the largest listed band covers (200). Nobody was refused. ` +
              `Ask CrossEngin for a quoted plan; until then the current plan stays as it is.`,
          };
        case "move_up_not_configured":
          return {
            subject: "The CRM plan could not be moved up",
            body:
              `${String(p.users)} people can now sign in to the CRM, more than ${capEn(p.fromMaxUsers)} covers. Nobody was refused. ` +
              `This deployment has no Stripe key, so the plan was not changed; the operator has been told in the log.`,
          };
      }
    },
    ar: (p) => {
      switch (p.event) {
        case "moved_up":
          return {
            subject: `انتقلت خطة نظام إدارة علاقات العملاء إلى ${capAr(p.toMaxUsers)}`,
            body:
              `يمكن الآن لـ${String(p.users)} شخص تسجيل الدخول، أكثر مما تغطيه ${capAr(p.fromMaxUsers)}، فانتقلت الخطة فورًا إلى ` +
              `${capAr(p.toMaxUsers)}. يُفوتر الفرق لبقية فترة الفوترة الآن. لم يُرفض أحد. ` +
              `إن عطّلت حسابات دخول عادت الخطة إلى الشريحة الأدنى عند التجديد.`,
          };
        case "moved_up_in_free_month":
          return {
            subject: `انتقلت خطة نظام إدارة علاقات العملاء إلى ${capAr(p.toMaxUsers)}`,
            body:
              `يمكن الآن لـ${String(p.users)} شخص تسجيل الدخول، أكثر مما تغطيه ${capAr(p.fromMaxUsers)}، فانتقلت الخطة فورًا إلى ` +
              `${capAr(p.toMaxUsers)}. شهرك الأول مجاني${p.freeUntil !== null ? ` حتى ${p.freeUntil.slice(0, 10)}` : ""}، ` +
              `فلا يُحتسب شيء على هذا الانتقال الآن؛ وحين ينتهي الشهر المجاني تُفوتر بقية فترة الفوترة بسعر ${capAr(p.toMaxUsers)}. لم يُرفض أحد.`,
          };
        case "over_trial_cap":
          return {
            subject: "الفترة التجريبية لنظام إدارة علاقات العملاء تغطي 10 مستخدمين",
            body:
              `يمكن الآن لـ${String(p.users)} شخص تسجيل الدخول، والفترة التجريبية تغطي ${capAr(p.fromMaxUsers)}. لم يُرفض أحد. ` +
              `تنتقل الخطة إلى ${capAr(p.toMaxUsers)} حين تنتهي الفترة التجريبية وتُسجَّل بطاقة.`,
          };
        case "needs_quote":
          return {
            subject: "يحتاج نظام إدارة علاقات العملاء إلى خطة بعرض سعر خاص",
            body:
              `يمكن الآن لـ${String(p.users)} شخص تسجيل الدخول، أكثر مما تغطيه أكبر شريحة معلنة (200). لم يُرفض أحد. ` +
              `اطلب من CrossEngin عرض سعر؛ وحتى ذلك الحين تبقى الخطة الحالية كما هي.`,
          };
        case "move_up_not_configured":
          return {
            subject: "تعذّر نقل خطة نظام إدارة علاقات العملاء إلى شريحة أعلى",
            body:
              `يمكن الآن لـ${String(p.users)} شخص تسجيل الدخول، أكثر مما تغطيه ${capAr(p.fromMaxUsers)}. لم يُرفض أحد. ` +
              `لا يوجد مفتاح Stripe في هذا النشر، فلم تتغير الخطة؛ وأُبلغ المشغّل في السجل.`,
          };
      }
    },
  },
  expense_withdrawn: {
    en: (p) => ({
      subject: `Your expense claim was closed: ${p.currency} ${p.amount}`,
      body:
        `Your ${p.currency} ${p.amount} claim from ${p.incurredOn} was refused in the ERP, ` +
        `and your manager has closed it, so it will not be paid. Their reason: ${p.reason.slice(0, 500)} ` +
        `If something can be corrected, file a new claim that corrects this one.`,
    }),
    ar: (p) => ({
      subject: `أُغلقت مطالبة مصروفاتك: ${p.currency} ${p.amount}`,
      body:
        `رُفضت مطالبتك بمبلغ ${p.currency} ${p.amount} بتاريخ ${p.incurredOn} في نظام تخطيط الموارد، ` +
        `وأغلقها مديرك، فلن تُدفع. سببه: ${p.reason.slice(0, 500)} ` +
        `إن كان من الممكن تصحيح شيء فقدّم مطالبة جديدة تصحّح هذه.`,
    }),
  },
  billing_trial_stuck: {
    en: (p) => ({
      subject: "Setting up this company's CRM subscription keeps failing",
      body:
        `The CRM has tried ${String(p.attempts)} times to set up this company's CRM line in Stripe and each attempt failed. ` +
        `The last answer was: ${p.reason.slice(0, 300)}. It keeps trying; whoever runs the deployment's Stripe account needs to fix the cause.`,
    }),
    ar: (p) => ({
      subject: "إعداد اشتراك هذه الشركة في نظام إدارة علاقات العملاء يفشل مرارًا",
      body:
        `حاول نظام إدارة علاقات العملاء ${String(p.attempts)} مرة إعداد بند اشتراك هذه الشركة في Stripe وفشلت كل محاولة. ` +
        `كان آخر رد: ${p.reason.slice(0, 300)}. ما زال يحاول؛ ويجب على من يدير حساب Stripe الخاص بالنشر إصلاح السبب.`,
    }),
  },
  marketing_request_awaiting_decision: {
    en: (p) => {
      const what = `${p.repName} asks for ${p.estimatedCost} ${p.currency} (${p.requestType.replaceAll("_", " ")}) for ${p.hcpName}, planned ${p.plannedOn}.`;
      return {
        subject: `Marketing request waiting for your ${p.step} approval`,
        body:
          p.standing === "delegate"
            ? `${what} ${p.onBehalfOf ?? "A colleague"} is away and named you to decide their marketing approvals, so you can decide the ${p.step} step in their place.`
            : p.standing === "away"
              ? `${what} You are recorded as away, and so is everybody else who can decide the ${p.step} step, so it waits for one of you.`
              : what,
      };
    },
    ar: (p) => {
      const step = MARKETING_STEP_AR[p.step];
      const what = `يطلب ${p.repName} ${p.estimatedCost} ${p.currency} (${REQUEST_TYPE_AR[p.requestType]}) لـ ${p.hcpName}، بتاريخ مخطط ${p.plannedOn}.`;
      return {
        subject: `طلب تسويقي بانتظار موافقتك في خطوة «${step}»`,
        body:
          p.standing === "delegate"
            ? `${what} ${p.onBehalfOf ?? "أحد الزملاء"} غائب وسمّاك لتقرّر موافقاته التسويقية، فيمكنك أن تقرّر خطوة «${step}» بدلًا منه.`
            : p.standing === "away"
              ? `${what} أنت مسجَّل غائبًا، وكذلك كل من يستطيع تقرير خطوة «${step}»، فهو ينتظر أحدكم.`
              : what,
      };
    },
  },
  marketing_request_decided: {
    en: (p) =>
      p.event === "approved"
        ? {
            subject: "Marketing request approved",
            body: `Your request for ${p.hcpName} (${p.estimatedCost} ${p.currency}) is approved. Record the actual cost once it is spent.`,
          }
        : {
            subject: "Marketing request refused",
            body: `Your request for ${p.hcpName} was refused at the ${p.step ?? "approval"} step: ${p.reason}`,
          },
    ar: (p) =>
      p.event === "approved"
        ? {
            subject: "تمت الموافقة على الطلب التسويقي",
            body: `تمت الموافقة على طلبك لـ ${p.hcpName} (${p.estimatedCost} ${p.currency}). سجّل التكلفة الفعلية بعد إنفاقها.`,
          }
        : {
            subject: "رُفض الطلب التسويقي",
            body: `رُفض طلبك لـ ${p.hcpName} في خطوة «${p.step === null ? "الموافقة" : MARKETING_STEP_AR[p.step]}»: ${p.reason}`,
          },
  },
  sample_count_awaiting_approval: {
    en: (p) => ({
      subject: "A stock count is waiting for your approval",
      body:
        p.standing === "supervisor"
          ? `A stock count found a difference on ${String(p.lots)} lot(s) and needs your approval before it is applied.`
          : p.standing === "delegate"
            ? `A stock count found a difference on ${String(p.lots)} lot(s). The approver is away and named you to decide in their place.`
            : `A stock count is waiting for approval and is now with you (${p.standing}): it waited past the company's limit, or the approver before you is away.`,
    }),
    ar: (p) => ({
      subject: "جرد مخزون بانتظار موافقتك",
      body:
        p.standing === "supervisor"
          ? `وجد جرد مخزون فرقًا في ${String(p.lots)} تشغيلة ويحتاج إلى موافقتك قبل تطبيقه.`
          : p.standing === "delegate"
            ? `وجد جرد مخزون فرقًا في ${String(p.lots)} تشغيلة. المعتمد غائب وسمّاك لتقرّر بدلًا منه.`
            : `جرد مخزون بانتظار الموافقة وهو الآن عندك (${COUNT_STANDING_AR[p.standing]}): انتظر أكثر من الحد الذي حددته الشركة، أو المعتمد الذي قبلك غائب.`,
    }),
  },
  sample_count_adjustment_decided: {
    en: (p) =>
      p.approved
        ? {
            subject: "Your stock count was approved",
            body: `The difference on your stock count was approved and ${String(p.adjustments)} adjustment(s) were applied.`,
          }
        : {
            subject: "Your stock count was sent back",
            body: `The difference on your stock count was rejected: ${p.reason}. Recount and submit it again.`,
          },
    ar: (p) =>
      p.approved
        ? {
            subject: "تمت الموافقة على جرد مخزونك",
            body: `تمت الموافقة على الفرق في جرد مخزونك وطُبّق ${String(p.adjustments)} تعديل.`,
          }
        : {
            subject: "أُعيد إليك جرد مخزونك",
            body: `رُفض الفرق في جرد مخزونك: ${p.reason}. أعد الجرد وقدّمه مرة أخرى.`,
          },
  },
  hcp_licence_expiring: {
    en: (p) => ({
      subject: "A prescriber's licence is about to run out",
      body: `${p.hcpName}'s licence ${p.licenceNumber} (${p.issuingAuthority}) runs out on ${p.validTo}, in ${String(p.daysLeft)} day(s).`,
    }),
    ar: (p) => ({
      subject: "ترخيص أحد الواصفين على وشك الانتهاء",
      body: `ينتهي ترخيص ${p.hcpName} رقم ${p.licenceNumber} (${p.issuingAuthority}) في ${p.validTo}، بعد ${String(p.daysLeft)} يوم.`,
    }),
  },
  disclosure_deadline_approaching: {
    en: (p) => disclosureEn(p, true),
    ar: (p) => disclosureAr(p, true),
  },
  disclosure_deadline_passed: {
    en: (p) => disclosureEn(p, false),
    ar: (p) => disclosureAr(p, false),
  },
  place_link_redirected: {
    en: (p) => ({
      subject: "A pharmacy link you recorded offline went to the pharmacy already in the register",
      body: `Your link from ${p.doctor} to "${p.queuedPharmacyName}" was recorded with ${p.pharmacyName}, because the pharmacy you added was refused: ${p.reason}`,
    }),
    ar: (p) => ({
      subject: "رابط صيدلية سجّلته دون اتصال رُبط بالصيدلية الموجودة في السجل",
      body: `سُجّل ربطك من ${p.doctor} إلى «${p.queuedPharmacyName}» مع ${p.pharmacyName}، لأن الصيدلية التي أضفتها رُفضت: ${p.reason}`,
    }),
  },
  expense_claim_awaiting_decision: {
    en: (p) => {
      const what = `${p.repName} claims ${p.amount} ${p.currency} (${p.category}) spent on ${p.incurredOn}.`;
      return {
        subject: "An expense claim is waiting for your decision",
        body:
          p.standing === "delegate"
            ? `${what} ${p.onBehalfOf ?? "A colleague"} is away and named you to decide their expense claims, so you can approve or reject it in their place.`
            : p.standing === "away"
              ? `${what} You are recorded as away, and so is everybody else who can decide it, so it waits for one of you.`
              : `${what} You supervise them, so you can approve or reject it.`,
      };
    },
    ar: (p) => {
      const what = `يطالب ${p.repName} بمبلغ ${p.amount} ${p.currency} (${p.category}) أُنفق في ${p.incurredOn}.`;
      return {
        subject: "مطالبة مصروفات بانتظار قرارك",
        body:
          p.standing === "delegate"
            ? `${what} ${p.onBehalfOf ?? "أحد الزملاء"} غائب وسمّاك لتقرّر مطالبات مصروفاته، فيمكنك اعتمادها أو رفضها بدلًا منه.`
            : p.standing === "away"
              ? `${what} أنت مسجَّل غائبًا، وكذلك كل من يستطيع تقريرها، فهي تنتظر أحدكم.`
              : `${what} أنت مشرف عليه، فيمكنك اعتمادها أو رفضها.`,
      };
    },
  },
  marketing_deciders_all_away: {
    en: (p) => ({
      subject: `A marketing request waits: everybody who can decide its ${p.step} step is away`,
      body:
        `${p.repName} asks for ${p.estimatedCost} ${p.currency} (${p.requestType.replaceAll("_", " ")}) for ${p.hcpName}, planned ${p.plannedOn}. ` +
        (p.deciders === 1
          ? `The one person who can decide the ${p.step} step is recorded as away` +
            (p.backAt === null ? "" : ` until ${p.backAt}`) +
            `, so nobody is expected to decide it until then. They can still decide it if they choose. `
          : `All ${String(p.deciders)} people who can decide the ${p.step} step are recorded as away` +
            (p.backAt === null ? "" : ` (the first is back at ${p.backAt})`) +
            `, so nobody is expected to decide it until then. They can still decide it if they choose. `) +
        (p.step === "marketing"
          ? `Naming another marketing approver who is here, or one of them recording a delegate or cancelling their absence, moves it sooner.`
          : `The requester's manager recording a delegate or cancelling their absence moves it sooner.`),
    }),
    ar: (p) => {
      const step = MARKETING_STEP_AR[p.step];
      return {
        subject: `طلب تسويقي ينتظر: كل من يستطيع تقرير خطوة «${step}» غائب`,
        body:
          `يطلب ${p.repName} ${p.estimatedCost} ${p.currency} (${REQUEST_TYPE_AR[p.requestType]}) لـ ${p.hcpName}، بتاريخ مخطط ${p.plannedOn}. ` +
          (p.deciders === 1
            ? `الشخص الوحيد الذي يستطيع تقرير خطوة «${step}» مسجَّل غائبًا` + (p.backAt === null ? "" : ` حتى ${p.backAt}`)
            : `جميع من يستطيعون تقرير خطوة «${step}»، وعددهم ${String(p.deciders)}، مسجَّلون غائبين` +
              (p.backAt === null ? "" : ` (أولهم يعود في ${p.backAt})`)) +
          `، فلا يُتوقع أن يقرّره أحد حتى ذلك الحين. ما زال بإمكانهم تقريره إن شاؤوا. ` +
          (p.step === "marketing"
            ? `تسمية معتمد تسويق آخر حاضر، أو تسجيل أحدهم مفوَّضًا أو إلغاء غيابه، هو ما يعجّل به.`
            : `تسجيل مدير مقدّم الطلب مفوَّضًا أو إلغاء غيابه هو ما يعجّل به.`),
      };
    },
  },
};

/** Renders a kind's notice in every language. The one way a `NoticeText` is made. */
export function noticeText<K extends NotificationKind>(kind: K, params: NoticeParams[K]): NoticeText {
  const render: Render<NoticeParams[K]> = NOTICE_TEXT[kind];
  const copies = {} as Record<NoticeLocale, NoticeCopy>;
  for (const locale of NOTICE_LOCALES) copies[locale] = render[locale](params);
  // Kept as JSON will keep them: what is stored is what a later render reads back.
  return { kind, copies, params: JSON.parse(JSON.stringify(params)) as Record<string, unknown> };
}

/**
 * Renders a stored notice's facts in one language, or null when that cannot be trusted: a kind this
 * binary has no text for, facts that are not an object, a renderer that throws on them, or words
 * that show a fact was missing (`undefined`, `[object Object]`, `NaN`).
 */
export function renderStoredNotice(kind: string, params: unknown, locale: NoticeLocale): NoticeCopy | null {
  if (params === null || typeof params !== "object" || Array.isArray(params)) return null;
  const render = (NOTICE_TEXT as Readonly<Record<string, Render<unknown> | undefined>>)[kind];
  if (render === undefined) return null;
  let copy: NoticeCopy;
  try {
    copy = render[locale](params);
  } catch {
    return null;
  }
  if (typeof copy.subject !== "string" || typeof copy.body !== "string") return null;
  if (/\bundefined\b|\[object Object\]|\bNaN\b/.test(copy.subject + copy.body)) return null;
  return copy;
}

/** A stored notice, as the inbox reads it. */
export interface StoredNotice {
  readonly kind: string;
  readonly subject: string;
  readonly body: string;
  /** The language the stored subject and body are written in. */
  readonly locale: string;
  readonly text_params: unknown;
}

/** How the inbox shows a notice: its words, their language, and whether they were rendered now. */
export interface ShownNotice extends NoticeCopy {
  readonly locale: NoticeLocale;
  /**
   * `stored`: the words as they were written. `rendered`: written again now, in the reader's
   * language, from the facts the notice keeps.
   */
  readonly text: "stored" | "rendered";
}

/**
 * The notice in its reader's language (docs/ADR-0029).
 *
 * The stored subject and body are the record. A notice is rendered in another language only when
 * its facts, rendered in the language it was stored in, reproduce the stored words EXACTLY: then the
 * facts are the ones the words were written from, and the translation says what the original said.
 * Otherwise — no facts kept, facts recovered from an old payload that do not match (a rep renamed
 * since), or a wording changed in a later release — the notice is shown as it was written.
 */
export function showNotice(n: StoredNotice, readerLocale: NoticeLocale): ShownNotice {
  const storedLocale: NoticeLocale = isNoticeLocale(n.locale) ? n.locale : "en";
  const asWritten: ShownNotice = { subject: n.subject, body: n.body, locale: storedLocale, text: "stored" };
  if (readerLocale === storedLocale || n.text_params === null || n.text_params === undefined) return asWritten;
  const again = renderStoredNotice(n.kind, n.text_params, storedLocale);
  if (again === null || again.subject !== n.subject || again.body !== n.body) return asWritten;
  const shown = renderStoredNotice(n.kind, n.text_params, readerLocale);
  if (shown === null) return asWritten;
  return { subject: shown.subject, body: shown.body, locale: readerLocale, text: "rendered" };
}
