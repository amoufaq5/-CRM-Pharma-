import { afterEach, describe, expect, it } from "vitest";

import { href, matchRoute, menuRoutes, parseHash, registerRoute, resetRoutesForTest, tabs, type RouteDefinition } from "./router.js";

const route = (path: string, extra: Partial<RouteDefinition> = {}): RouteDefinition => ({
  path,
  area: extra.area ?? "test",
  render: () => path,
  ...extra,
});

afterEach(() => resetRoutesForTest());

describe("matchRoute", () => {
  it("matches a literal path and the home path", () => {
    registerRoute(route("/"));
    registerRoute(route("/samples"));
    expect(matchRoute("/")?.route.path).toBe("/");
    expect(matchRoute("/samples")?.route.path).toBe("/samples");
    expect(matchRoute("/nowhere")).toBeNull();
  });

  it("extracts and decodes parameters", () => {
    registerRoute(route("/accounts/:id/visits/:visitId"));
    const m = matchRoute("/accounts/ACC%2F1/visits/v-9");
    expect(m?.params).toEqual({ id: "ACC/1", visitId: "v-9" });
  });

  it("does not match a path with a different number of segments", () => {
    registerRoute(route("/accounts/:id"));
    expect(matchRoute("/accounts")).toBeNull();
    expect(matchRoute("/accounts/1/more")).toBeNull();
  });

  it("prefers a literal segment over a parameter, whatever the registration order", () => {
    registerRoute(route("/samples/:lotId"));
    registerRoute(route("/samples/policy"));
    expect(matchRoute("/samples/policy")?.route.path).toBe("/samples/policy");
    expect(matchRoute("/samples/LOT-1")?.params).toEqual({ lotId: "LOT-1" });
  });

  it("treats a malformed escape as no match rather than throwing", () => {
    registerRoute(route("/accounts/:id"));
    expect(matchRoute("/accounts/%E0%A4%A")).toBeNull();
  });
});

describe("registerRoute", () => {
  it("refuses two routes of the same shape, naming both areas", () => {
    registerRoute(route("/accounts/:id", { area: "accounts" }));
    expect(() => registerRoute(route("/accounts/:accountId", { area: "visits" }))).toThrow(/accounts.*visits|visits.*accounts/);
  });

  it("refuses a path that does not start with a slash", () => {
    expect(() => registerRoute(route("samples"))).toThrow(/must start/);
  });
});

describe("parseHash", () => {
  it("reads the path and the query", () => {
    const at = parseHash("#/samples?lot=LOT-1");
    expect(at.path).toBe("/samples");
    expect(at.query.get("lot")).toBe("LOT-1");
  });

  it("treats an empty or non-path hash as home, and drops a trailing slash", () => {
    expect(parseHash("").path).toBe("/");
    expect(parseHash("#").path).toBe("/");
    expect(parseHash("#section-3").path).toBe("/");
    expect(parseHash("#/samples/").path).toBe("/samples");
  });
});

describe("href", () => {
  it("fills and encodes parameters, and adds a query", () => {
    expect(href("/accounts/:id", { id: "ACC/1" })).toBe("#/accounts/ACC%2F1");
    expect(href("/samples", {}, { lot: "a b" })).toBe("#/samples?lot=a+b");
  });

  it("throws on a missing parameter rather than linking to /undefined", () => {
    expect(() => href("/accounts/:id")).toThrow(/:id/);
  });

  it("round-trips through parseHash and matchRoute", () => {
    registerRoute(route("/accounts/:id"));
    const at = parseHash(href("/accounts/:id", { id: "ACC 7/x" }));
    expect(matchRoute(at.path)?.params).toEqual({ id: "ACC 7/x" });
  });
});

describe("tabs and menu", () => {
  it("orders tabs and menu entries by their own order, not registration order", () => {
    const icon = "<svg/>";
    registerRoute(route("/more", { tab: { order: 40, label: () => "More", icon } }));
    registerRoute(route("/", { tab: { order: 0, label: () => "Today", icon } }));
    registerRoute(route("/samples", { tab: { order: 20, label: () => "Samples", icon } }));
    registerRoute(route("/erp", { menu: { order: 30, label: () => "ERP" } }));
    registerRoute(route("/config", { menu: { order: 10, label: () => "Config" } }));
    expect(tabs().map((r) => r.path)).toEqual(["/", "/samples", "/more"]);
    expect(menuRoutes().map((r) => r.path)).toEqual(["/config", "/erp"]);
  });

  it("leaves out a menu entry whose visibility says no, and asks again on every call", () => {
    let manager = false;
    registerRoute(route("/team", { menu: { order: 5, label: () => "Team", visible: () => manager } }));
    registerRoute(route("/erp", { menu: { order: 30, label: () => "ERP" } }));
    expect(menuRoutes().map((r) => r.path)).toEqual(["/erp"]);
    manager = true;
    expect(menuRoutes().map((r) => r.path)).toEqual(["/team", "/erp"]);
    // Hidden from the menu, still reachable by a deep link: the screen says who it is for.
    manager = false;
    expect(matchRoute("/team")?.route.path).toBe("/team");
  });
});
