import { describe, expect, it } from "vitest";

import {
  ANNUAL_PRICE_MONTHS,
  BILLING_MODULE_IDS,
  CRM_BANDS,
  CRM_TENANT_METADATA_KEY,
  CRM_TRIAL,
  ERP_TENANT_METADATA_KEY,
  LAPSED_READ_ONLY_GRACE_DAYS,
  PRICE_METADATA,
  TENANT_METADATA_KEY,
  USER_BAND_IDS,
  bandForUsers,
  bandIsAbove,
  lookupKey,
  productId,
  resolvePrice,
  unitAmountCents,
} from "./catalog.js";

/**
 * The vocabulary is shared with the ERP's billing (its `module-catalog.ts`): the same lookup keys,
 * product ids, price metadata and company keys. These literals are written out rather than derived,
 * so a change on either side shows up here as a diff someone has to read, not as a silent
 * disagreement about which Stripe price is the CRM's.
 */
describe("the catalog the CRM shares with the ERP", () => {
  it("names the three modules, the six bands and the two intervals exactly as the ERP does", () => {
    expect(BILLING_MODULE_IDS).toEqual(["erp_core", "erp_industry_pack", "crm_pharma"]);
    expect(USER_BAND_IDS).toEqual(["u10", "u25", "u50", "u100", "u200", "quoted"]);
  });

  it("spells lookup keys and product ids as `crossengin_<module>_<band>_<interval>`", () => {
    expect(lookupKey("crm_pharma", "u10", "month")).toBe("crossengin_crm_pharma_u10_month");
    expect(lookupKey("crm_pharma", "u200", "year")).toBe("crossengin_crm_pharma_u200_year");
    expect(productId("crm_pharma")).toBe("crossengin_crm_pharma");
  });

  it("names the price metadata and the company keys the ERP reads", () => {
    expect(PRICE_METADATA).toEqual({ module: "crossengin_module", band: "crossengin_band", maxUsers: "crossengin_max_users" });
    expect([ERP_TENANT_METADATA_KEY, CRM_TENANT_METADATA_KEY, TENANT_METADATA_KEY]).toEqual(["erp_tenant_id", "crm_tenant_id", "tenant_id"]);
  });

  it("prices the CRM's bands as the accepted model does", () => {
    expect(CRM_BANDS.map((b) => [b.id, b.maxUsers, b.monthlyUsd])).toEqual([
      ["u10", 10, 199],
      ["u25", 25, 399],
      ["u50", 50, 699],
      ["u100", 100, 1199],
      ["u200", 200, 1990],
      ["quoted", null, null],
    ]);
    expect(ANNUAL_PRICE_MONTHS).toBe(10);
    expect(unitAmountCents("u10", "month")).toBe(19_900);
    expect(unitAmountCents("u10", "year")).toBe(199_000);
    expect(unitAmountCents("quoted", "month")).toBeNull();
  });

  it("starts a trial at 30 days on the 10-user band, and keeps a lapsed company reading for 14 days", () => {
    expect(CRM_TRIAL).toEqual({ days: 30, band: "u10" });
    expect(LAPSED_READ_ONLY_GRACE_DAYS).toBe(14);
  });
});

describe("bands", () => {
  it("picks the smallest band whose cap admits the count, and a quote past 200", () => {
    expect(bandForUsers(0)).toBe("u10");
    expect(bandForUsers(10)).toBe("u10");
    expect(bandForUsers(11)).toBe("u25");
    expect(bandForUsers(25)).toBe("u25");
    expect(bandForUsers(26)).toBe("u50");
    expect(bandForUsers(200)).toBe("u200");
    expect(bandForUsers(201)).toBe("quoted");
  });

  it("orders bands", () => {
    expect(bandIsAbove("u25", "u10")).toBe(true);
    expect(bandIsAbove("u10", "u25")).toBe(false);
    expect(bandIsAbove("u10", "u10")).toBe(false);
    expect(bandIsAbove("quoted", "u200")).toBe(true);
  });
});

describe("resolvePrice", () => {
  const facts = (lookupKeyValue: string | null, interval: string | null, metadata: Record<string, string> = {}) => ({
    priceId: "price_x",
    lookupKey: lookupKeyValue,
    recurringInterval: interval,
    metadata,
  });

  it("reads the CRM's line off its lookup key, with the band's cap", () => {
    expect(resolvePrice(facts("crossengin_crm_pharma_u25_month", "month"))).toEqual({
      kind: "module",
      module: "crm_pharma",
      band: "u25",
      interval: "month",
      maxUsers: 25,
    });
  });

  it("reads the ERP's lines too, without claiming to know their cap", () => {
    expect(resolvePrice(facts("crossengin_erp_core_u10_year", "year"))).toEqual({
      kind: "module",
      module: "erp_core",
      band: "u10",
      interval: "year",
      maxUsers: null,
    });
  });

  it("believes the price's recurring interval over a key that disagrees, and falls to the metadata", () => {
    expect(resolvePrice(facts("crossengin_crm_pharma_u10_month", "year"))).toEqual({ kind: "other" });
    expect(
      resolvePrice(facts("crossengin_crm_pharma_u10_month", "year", { crossengin_module: "crm_pharma", crossengin_band: "u10" })),
    ).toMatchObject({ module: "crm_pharma", interval: "year" });
  });

  it("reads a quoted price by its metadata, cap included", () => {
    expect(
      resolvePrice(facts(null, "month", { crossengin_module: "crm_pharma", crossengin_band: "quoted", crossengin_max_users: "350" })),
    ).toEqual({ kind: "module", module: "crm_pharma", band: "quoted", interval: "month", maxUsers: 350 });
    expect(resolvePrice(facts(null, "month", { crossengin_module: "crm_pharma", crossengin_band: "quoted" }))).toMatchObject({ maxUsers: null });
  });

  it("calls the AI overage line and an unknown price `other`", () => {
    expect(resolvePrice(facts("crossengin_ai_overage_month", "month"))).toEqual({ kind: "other" });
    expect(resolvePrice(facts("someone_elses_price", "month"))).toEqual({ kind: "other" });
    expect(resolvePrice(facts(null, null))).toEqual({ kind: "other" });
  });
});
