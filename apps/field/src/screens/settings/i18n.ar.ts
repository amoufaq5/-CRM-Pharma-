import type { TranslationOf } from "../../i18n/index.js";
import type { en } from "./i18n.en.js";

export const ar: TranslationOf<typeof en> = {
  tab: "المزيد",
  title: "المزيد",
  sectionsHeading: "شاشات أخرى",
  languageHeading: "اللغة",
  languageNote: "يُحفظ الاختيار على هذا الجهاز. تُعرض الأسماء وأرقام التشغيلات ورسائل الخادم كما سُجّلت.",
  current: "المستخدمة",
  signedInHeading: "تسجيل الدخول",
  territoryCount: { zero: "لا توجد مناطق", one: "منطقة واحدة", two: "منطقتان", few: "{count} مناطق", other: "{count} منطقة" },
  accountCount: { zero: "لا يوجد عملاء", one: "عميل واحد", two: "عميلان", few: "{count} عملاء", many: "{count} عميلًا", other: "{count} عميل" },
  notKnown: "لم يُبلَّغ هذا الجهاز بعدُ بهوية من سجّل الدخول.",
  serverHeading: "الخادم",
  sameOrigin: "عنوان هذا التطبيق نفسه",
};
