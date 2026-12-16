import type { TranslationOf } from "../i18n/index.js";
import type { en } from "./i18n.en.js";

export const ar: TranslationOf<typeof en> = {
  loading: "جارٍ التحميل…",
  empty: "لا يوجد شيء هنا بعد.",
  errorHeading: "حدث خطأ",
  offlineHeading: "أنت غير متصل بالشبكة",
  offlineBody: "يتطلب هذا اتصالًا بالشبكة. ما يزال ما يحتفظ به هذا الجهاز معروضًا، ولم يُفقد شيء مما سجّلته.",
  retry: "إعادة المحاولة",
  back: "رجوع",
};
