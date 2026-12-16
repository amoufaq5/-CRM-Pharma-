import { describe, expect, it } from "vitest";

import {
  AgentIdentityRefusedError,
  CRM_REFUSED_ERP_ROLES,
  checkAgentIdentity,
  parseAgentKey,
  parseAgentProposal,
  parseAgentSelf,
} from "./agent.js";

const TENANT = "01a27fe3-f3ad-73e1-81db-724cede77170";
const AGENT = "06acf490-8113-4631-9936-635c0b89ba3c";
const SECRET = "A".repeat(43);

describe("parseAgentKey", () => {
  it("reads the tenant and agent a well-formed key names", () => {
    expect(parseAgentKey(`cea_${TENANT}_${AGENT}_${SECRET}`)).toEqual({ tenantId: TENANT, agentId: AGENT });
  });

  it("refuses anything that is not exactly the ERP's shape", () => {
    for (const bad of [
      "",
      `${TENANT}_${AGENT}_${SECRET}`,
      `cea_${TENANT}_${AGENT}_${SECRET.slice(1)}`,
      `cea_${TENANT}_${AGENT}_${SECRET}x`,
      `cea_not-a-uuid_${AGENT}_${SECRET}`,
      `cea_${TENANT}_${AGENT}_${"+".repeat(43)}`,
      `Bearer cea_${TENANT}_${AGENT}_${SECRET}`,
    ]) {
      expect(parseAgentKey(bad), bad).toBeNull();
    }
  });
});

describe("checkAgentIdentity (docs/ADR-0002)", () => {
  const self = { agentId: AGENT, name: "CRM", roles: ["erp_viewer", "warehouse_clerk"], automaticWrites: [] };

  it("accepts the expected agent holding narrow roles", () => {
    expect(checkAgentIdentity(TENANT, { tenantId: TENANT, agentId: AGENT }, self)).toBeNull();
  });

  it("refuses an agent holding any administrator role", () => {
    for (const role of CRM_REFUSED_ERP_ROLES) {
      const refused = checkAgentIdentity(TENANT, { tenantId: TENANT, agentId: AGENT }, { ...self, roles: ["erp_viewer", role] });
      expect(refused).toBeInstanceOf(AgentIdentityRefusedError);
      expect(refused?.message).toContain(role);
    }
  });

  it("refuses when the ERP answers for a different agent than the key names", () => {
    const refused = checkAgentIdentity(
      TENANT,
      { tenantId: TENANT, agentId: "11111111-1111-4111-8111-111111111111" },
      self,
    );
    expect(refused).toBeInstanceOf(AgentIdentityRefusedError);
  });

  it("refuses erp_admin and platform_admin by default", () => {
    expect([...CRM_REFUSED_ERP_ROLES].sort()).toEqual(["erp_admin", "platform_admin"]);
  });
});

describe("the strict readers of the ERP's agent routes", () => {
  it("reads the self route and refuses a shape it does not recognise", () => {
    expect(parseAgentSelf({ agentId: AGENT, name: "CRM", roles: ["erp_viewer"], automaticWrites: [] })).not.toBeNull();
    expect(parseAgentSelf({ agentId: AGENT, name: "CRM", roles: "erp_viewer", automaticWrites: [] })).toBeNull();
    expect(parseAgentSelf(null)).toBeNull();
  });

  it("refuses a proposal whose status is not one the ERP stores", () => {
    expect(parseAgentProposal({ id: "p", operationId: "x", status: "maybe" })).toBeNull();
  });
});
