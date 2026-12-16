import { describe, expect, it } from "vitest";
import { NOTIFICATION_KINDS } from "@crm/notify";

import { PUSH_LOCALES, PUSH_TITLES, pushText } from "./titles.js";

describe("what a push says", () => {
  it("has a title in both languages for every kind the inbox can raise", () => {
    for (const kind of NOTIFICATION_KINDS) {
      for (const locale of PUSH_LOCALES) {
        const title = PUSH_TITLES[kind][locale];
        expect(title.length, `${kind}/${locale}`).toBeGreaterThan(5);
        // A lock screen truncates; a title that needs a second line has stopped being a title.
        expect(title.length, `${kind}/${locale}`).toBeLessThanOrEqual(60);
        expect(title, `${kind}/${locale} is a template, and nothing fills it`).not.toMatch(/[{}]/);
      }
      expect(PUSH_TITLES[kind].ar, `${kind}: Arabic in Arabic script`).toMatch(/[\u0600-\u06FF]/);
      expect(PUSH_TITLES[kind].en).toMatch(/^[\x20-\x7E]+$/);
    }
  });

  it("falls back to a generic title for a kind this binary has never heard of", () => {
    expect(pushText("a_kind_from_the_future", "en").title).toBe("You have a new notification");
    expect(pushText("a_kind_from_the_future", "ar").title).toBe("لديك إشعار جديد");
  });

  it("says the same body whatever the kind, so nothing about the signal is in it", () => {
    const bodies = new Set(NOTIFICATION_KINDS.map((k) => pushText(k, "en").body));
    expect(bodies.size).toBe(1);
    expect(pushText("erp_write_failed", "ar").body).toMatch(/[\u0600-\u06FF]/);
  });
});
