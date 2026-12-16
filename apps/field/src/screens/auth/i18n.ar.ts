import type { TranslationOf } from "../../i18n/index.js";
import type { en } from "./i18n.en.js";

export const ar: TranslationOf<typeof en> = {
  heading: "تسجيل الدخول",
  redirectNote: "ستُنقل إلى صفحة تسجيل الدخول الخاصة بمؤسستك.",
  signIn: "تسجيل الدخول",
  noIssuer: "لم يُضبط مزوّد هوية لهذا النشر، ولذلك لا يتوفر تسجيل دخول.",
  noIssuerHelp:
    "اضبط <code>oidc.issuer</code> في <code>config.json</code>. تتحقق الواجهة البرمجية من الرموز بمفاتيح JWKS الخاصة بذلك المُصدِر، ولا ترى كلمة المرور أبدًا.",
  devTitle: "نسخة تطوير.",
  devBody: "يمكن لصق رمز وصول هنا بدلًا من تسجيل الدخول. يُحذف هذا المسار كليًا من نسخة الإنتاج.",
  devToken: "رمز الوصول",
  devTenant: "معرّف الجهة المستأجِرة (يُرسَل في الترويسة x-tenant-id إذا لم يتضمن الرمز مطالبة بالجهة)",
  devUse: "استخدام هذا الرمز",
  devPasteFirst: "الصق الرمز أولًا.",
  startFailed: "تعذّر بدء تسجيل الدخول: {detail}",
};
