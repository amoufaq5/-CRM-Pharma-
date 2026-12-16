import type { TranslationOf } from "./index.js";
import type { en } from "./i18n.en.js";

export const ar: TranslationOf<typeof en> = {
  never: "لم يحدث قط",
  agoSeconds: {
    zero: "الآن",
    one: "منذ ثانية",
    two: "منذ ثانيتين",
    few: "منذ {count} ثوانٍ",
    many: "منذ {count} ثانية",
    other: "منذ {count} ثانية",
  },
  agoMinutes: {
    zero: "منذ أقل من دقيقة",
    one: "منذ دقيقة",
    two: "منذ دقيقتين",
    few: "منذ {count} دقائق",
    many: "منذ {count} دقيقة",
    other: "منذ {count} دقيقة",
  },
  agoHours: {
    zero: "منذ أقل من ساعة",
    one: "منذ ساعة",
    two: "منذ ساعتين",
    few: "منذ {count} ساعات",
    many: "منذ {count} ساعة",
    other: "منذ {count} ساعة",
  },
  agoDays: {
    zero: "اليوم",
    one: "منذ يوم",
    two: "منذ يومين",
    few: "منذ {count} أيام",
    many: "منذ {count} يومًا",
    other: "منذ {count} يوم",
  },
  none: "—",
};
