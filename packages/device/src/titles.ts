import type { NotificationKind } from "@crm/notify";

/**
 * What a push SAYS, which is deliberately almost nothing.
 *
 * A push is carried by Google's and Apple's servers and shown on a lock screen that anybody
 * standing next to the rep can read. The notification it announces may name a doctor, a lot
 * number or a refused claim — so none of that travels. The push says which KIND of thing
 * happened, in the rep's language, and the app opens the notification itself by id over the
 * authenticated API (docs/ADR-0006).
 *
 * The map is TOTAL over `NotificationKind`: adding a kind without a title here is a compile
 * error, not a push that falls back to a generic sentence nobody chose. The generic sentence
 * exists only for a kind this binary has never heard of — a newer server writing a row an
 * older scheduler drains.
 */
export const PUSH_LOCALES = ["en", "ar"] as const;
export type PushLocale = (typeof PUSH_LOCALES)[number];

export interface PushText {
  readonly title: string;
  readonly body: string;
}

const BODY: Readonly<Record<PushLocale, string>> = {
  en: "Open the CRM to read it.",
  ar: "افتح نظام إدارة علاقات العملاء لقراءته.",
};

export const PUSH_TITLES: Readonly<Record<NotificationKind, Readonly<Record<PushLocale, string>>>> = {
  disposal_obligation_raised: {
    en: "Stock in your bag needs disposing of",
    ar: "مخزون في حقيبتك يجب التخلص منه",
  },
  disposal_obligation_overdue: {
    en: "A disposal is overdue",
    ar: "عملية تخلص متأخرة عن موعدها",
  },
  call_plan_submitted: {
    en: "A call plan is waiting for your approval",
    ar: "خطة زيارات بانتظار موافقتك",
  },
  call_plan_approved: {
    en: "Your call plan was approved",
    ar: "تمت الموافقة على خطة زياراتك",
  },
  call_plan_returned: {
    en: "Your call plan was returned",
    ar: "أُعيدت إليك خطة زياراتك",
  },
  sample_transfer_awaiting_acceptance: {
    en: "Samples are waiting for you to accept",
    ar: "عينات بانتظار قبولك",
  },
  sample_transfer_recalled: {
    en: "A sample transfer was recalled",
    ar: "تم استرداد تحويل عينات",
  },
  erp_write_failed: {
    en: "Something you recorded did not reach the ERP",
    ar: "لم يصل أمر سجّلته إلى نظام تخطيط الموارد",
  },
  expense_post_blocked: {
    en: "An expense claim needs attention",
    ar: "مطالبة مصروفات تحتاج إلى متابعة",
  },
  config_change_awaiting_approval: {
    en: "A change is waiting for your approval",
    ar: "تغيير بانتظار موافقتك",
  },
  config_change_approval_overdue: {
    en: "An approval is overdue",
    ar: "موافقة متأخرة عن موعدها",
  },
  referential_orphans_found: {
    en: "A data check found a problem",
    ar: "عثر فحص البيانات على مشكلة",
  },
  // The three sample-custody kinds (0082, 0084; ADR-0005).
  sample_issue_awaiting_receipt: {
    en: "Samples were issued to you to confirm",
    ar: "صُرفت لك عينات بانتظار تأكيدك",
  },
  sample_issue_disputed: {
    en: "A sample delivery was reported as wrong",
    ar: "أُبلغ عن خطأ في تسليم عينات",
  },
  sample_reconciliation_difference: {
    en: "A sample stock check found a difference",
    ar: "وجد فحص مخزون العينات فرقًا",
  },  // 0093: to administrators, once per change of the ERP's standing for this tenant.
  erp_tenant_standing_changed: {
    en: "The ERP connection changed",
    ar: "تغيّرت حالة الاتصال بنظام تخطيط الموارد",
  },
  // 0120 (docs/ADR-0010): to administrators, once per band the CRM plan reaches.
  billing_band_changed: {
    en: "The CRM plan changed",
    ar: "تغيّرت خطة اشتراك نظام إدارة العملاء",
  },
  // 0150 (docs/ADR-0016): to the claimant, once, when a manager closes a claim the ERP refused.
  expense_withdrawn: {
    en: "An expense claim was closed",
    ar: "أُغلقت مطالبة مصروفات",
  },
  // 0150 (docs/ADR-0016): to administrators, when the CRM line's setup keeps failing.
  billing_trial_stuck: {
    en: "The CRM subscription could not be set up",
    ar: "تعذّر إعداد اشتراك نظام إدارة العملاء",
  },
  // 0148 (docs/ADR-0015): marketing requests.
  marketing_request_awaiting_decision: {
    en: "A marketing request is waiting for your approval",
    ar: "طلب تسويقي بانتظار موافقتك",
  },
  marketing_request_decided: {
    en: "Your marketing request was decided",
    ar: "صدر قرار بشأن طلبك التسويقي",
  },
  // 0180, 0181 (docs/ADR-0018): count approval and the prescriber licence register.
  sample_count_awaiting_approval: {
    en: "A stock count is waiting for your approval",
    ar: "جرد مخزون بانتظار موافقتك",
  },
  sample_count_adjustment_decided: {
    en: "Your stock count was decided",
    ar: "صدر قرار بشأن جرد المخزون الخاص بك",
  },
  hcp_licence_expiring: {
    en: "A prescriber's licence is about to run out",
    ar: "ترخيص ممارس صحي على وشك الانتهاء",
  },
  // 0240 (docs/ADR-0024): the yearly transfers-of-value disclosure deadline.
  disclosure_deadline_approaching: {
    en: "The transfers-of-value disclosure is due soon",
    ar: "موعد الإفصاح عن عمليات نقل القيمة يقترب",
  },
  disclosure_deadline_passed: {
    en: "The transfers-of-value disclosure is past its deadline",
    ar: "تجاوز الإفصاح عن عمليات نقل القيمة موعده النهائي",
  },
  // 0260 (docs/ADR-0026): a link queued offline went to the pharmacy already in the register.
  place_link_redirected: {
    en: "A pharmacy link you recorded offline was moved",
    ar: "نُقل ربط بصيدلية سجّلته دون اتصال",
  },
  // 0280 (docs/ADR-0028): expense claims read the absence calendar, and every marketing decider away.
  expense_claim_awaiting_decision: {
    en: "An expense claim is waiting for your decision",
    ar: "مطالبة مصروفات بانتظار قرارك",
  },
  marketing_deciders_all_away: {
    en: "Everybody who can decide a marketing request is away",
    ar: "كل من يستطيع تقرير طلب تسويقي غائب",
  },
};

const GENERIC: Readonly<Record<PushLocale, string>> = {
  en: "You have a new notification",
  ar: "لديك إشعار جديد",
};

export function isPushLocale(value: unknown): value is PushLocale {
  return value === "en" || value === "ar";
}

/** The title and body for a kind, in the device's language. Never anything from the signal. */
export function pushText(kind: string, locale: PushLocale): PushText {
  const titles = (PUSH_TITLES as Readonly<Record<string, Readonly<Record<PushLocale, string>>>>)[kind];
  return { title: titles?.[locale] ?? GENERIC[locale], body: BODY[locale] };
}
