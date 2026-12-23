import type { TranslationOf } from "../../i18n/index.js";
import type { en } from "./i18n.en.js";

export const ar: TranslationOf<typeof en> = {
  // ---- shared ----
  serverSaid: "قال الخادم: {detail}",
  noNetwork: "لا توجد شبكة، فلم يُرسل شيء. سجل التراخيص محفوظ في الخادم.",
  offline: "لا توجد شبكة. يُقرأ سجل التراخيص من الخادم ولا يُحفظ على هذا الجهاز.",
  loadFailed: "تعذّر تحميل هذه الصفحة.",
  saved: "تم الحفظ.",
  dash: "—",
  yourReason: "سببك",
  reasonPlaceholder: "سبب هذا التغيير في جملة",
  sayWhy: "اذكر السبب في جملة من عشرة أحرف على الأقل: يُسجَّل كل تغيير في السجل باسمك.",

  // ---- menu ----
  menuRegister: "تراخيص الممارسين الصحيين",
  menuRegisterDescription: "الامتثال — التراخيص التي يحملها الأطباء، والتجديدات المستحقة، والاستيراد من ملف، وهل يتطلب تسليم العيّنات ترخيصًا.",
  menuCheck: "التحقق من ترخيص ممارس صحي",
  menuCheckDescription: "هل يحمل الطبيب ترخيصًا ساريًا اليوم، قبل أن تسلّمه العيّنات.",

  // ---- standing ----
  standing_valid: "مرخَّص",
  standing_not_yet_valid: "الترخيص لم يسرِ بعد",
  standing_expired: "انتهى الترخيص",
  standing_revoked: "أُلغي الترخيص",
  standing_absent: "لا يوجد ترخيص في السجل",
  required_none: "لا تشترط الشركة ترخيصًا لتسليم العيّنات.",
  required_controlled: "يُشترط الترخيص لتسليم العيّنات الخاضعة للرقابة.",
  required_drug_samples: "يُشترط الترخيص لتسليم أي عيّنة دوائية.",

  // ---- check ----
  checkHeading: "التحقق من ترخيص ممارس صحي",
  contactLabel: "معرّف جهة اتصال الطبيب",
  check: "تحقّق",
  checkNeedsId: "أدخل معرّف جهة اتصال الطبيب.",
  standingLine: "{standing} · {number} ({authority})",
  validRange: "ساري من {from} إلى {to}",
  noEnd: "بلا تاريخ انتهاء",

  // ---- register ----
  registerHeading: "تراخيص الممارسين الصحيين",
  notKeeper: "لا يدير سجل التراخيص إلا مسؤول الامتثال أو المسؤول.",
  searchLabel: "البحث بالاسم أو رقم الترخيص",
  search: "ابحث",
  noLicences: "لا توجد تراخيص في السجل بعد.",
  licenceLine: "{name} · {number}",
  licenceMeta: "{authority}، {country}{region} · من {from} إلى {to}",
  revokedMeta: "مُلغى: {reason}",
  revoke: "إلغاء",
  revokeWhy: "يتطلب الإلغاء سببًا من عشرة أحرف على الأقل.",

  // ---- policy ----
  policyHeading: "متى يتطلب التسليم ترخيصًا",
  requiredLabel: "اشتراط ترخيص ساري لـ",
  opt_none: "لا تسليم (السجل للتوثيق فقط)",
  opt_controlled: "العيّنات الخاضعة للرقابة",
  opt_drug_samples: "كل عيّنة دوائية",
  warnDays: "التنبيه قبل انتهاء الترخيص بهذا العدد من الأيام",
  savePolicy: "احفظ",
  badWarnDays: "أدخل عددًا صحيحًا من الأيام بين 1 و365.",

  // ---- record ----
  recordHeading: "تسجيل ترخيص",
  hcpName: "اسم الطبيب",
  licenceNumber: "رقم الترخيص",
  authority: "الجهة المصدرة",
  country: "الدولة (حرفان، مثل AE)",
  region: "الإمارة أو المحافظة أو الولاية (اختياري)",
  specialty: "التخصص (اختياري)",
  validFrom: "ساري من (YYYY-MM-DD)",
  validTo: "ساري حتى (YYYY-MM-DD، اتركه فارغًا إن لم يكن له تاريخ انتهاء)",
  documentReference: "مرجع المستند (اختياري)",
  recordIt: "سجّل",

  // ---- import ----
  importHeading: "الاستيراد من ملف CSV",
  importIntro: "ترخيص واحد في كل سطر مع سطر عناوين: erp_contact_id وhcp_name وlicence_number وissuing_authority وcountry وvalid_from، واختياريًا region وspecialty وvalid_to وdocument_reference. الملف الذي فيه مشكلة في أي سطر لا يُستورد منه شيء.",
  csvLabel: "الصق محتوى الملف",
  dryRun: "افحص الملف أولًا دون حفظ أي شيء",
  importIt: "استورد",
  imported: "{rows} سطر: {created} جديد، {updated} مُعدَّل، {unchanged} مطابق لما هو مسجَّل.",
  checked: "تم الفحص دون حفظ — {rows} سطر: {created} سيكون جديدًا، {updated} سيُعدَّل، {unchanged} مطابق لما هو مسجَّل.",

  // ---- expiring ----
  expiringHeading: "تنتهي خلال {days} يوم",
  expiringNone: "لا يوجد.",
  expiringLine: "{name} · {number} · ينتهي في {date} ({days} يوم)",
};
