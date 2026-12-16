import { describe, expect, it, vi } from "vitest";

vi.mock("../../shell/render.js", () => ({ render: () => undefined }));

import { href, matchRoute } from "../../router.js";
import "../registry.js";
import { TEAM_LINKS } from "./screens.js";

const REP = "55555555-5555-4555-8555-555555555555";

/**
 * The team area links to screens other areas register (visits, samples) and registers neither,
 * so nothing but this test notices a link to a path no area serves: the router would draw its
 * "not found" screen for a manager's tap. Both areas were written in parallel with this one.
 */
describe("the team area's links to other areas", () => {
  it("each lands on a route that another area registered", () => {
    const visits = matchRoute(href(TEAM_LINKS.visits, { id: REP }).slice(1));
    expect(visits?.route.area).toBe("visits");
    expect(visits?.params).toEqual({ id: REP });

    const samples = matchRoute(href(TEAM_LINKS.samples, { repId: REP }).slice(1));
    expect(samples?.route.area).toBe("samples");
    expect(samples?.params).toEqual({ repId: REP });
  });
});
