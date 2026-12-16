import { describe, expect, it } from "vitest";

import { AgentIdentityRefusedError } from "./agent.js";
import { ErpClient, type FetchLike, type TenantCredential } from "./client.js";
import { toErpError } from "./problems.js";
import {
  classifyProbeError,
  standingFromWriteError,
  tenantLifecycleRefusal,
  TENANT_LIFECYCLE_PROBLEM,
} from "./standing.js";

const TENANT = "01a27fe3-f3ad-73e1-81db-724cede77170";
const AGENT = "06acf490-8113-4631-9936-635c0b89ba3c";
const NEXT = "1b1b1b1b-1b1b-41b1-81b1-1b1b1b1b1b1b";
const KEY = `cea_${TENANT}_${AGENT}_${"A".repeat(43)}`;
const NEXT_KEY = `cea_${TENANT}_${NEXT}_${"B".repeat(43)}`;

/** The gate's 403, byte for byte the shape `tenantStateProblem` in the ERP builds. */
function gate(status: string | null, write = true): ReturnType<typeof toErpError> {
  return toErpError(403, {
    type: "https://crossengin.dev/problems/tenant-lifecycle-state",
    title: "Workspace unavailable",
    status: 403,
    detail: status === "deleted" ? "This workspace has been deleted." : `This workspace is ${String(status)}.`,
    tenantStatus: status,
    reason: status === null ? "tenant_not_provisioned" : write ? "tenant_writes_blocked" : "tenant_reads_blocked",
  });
}

describe("tenantLifecycleRefusal — the ERP's tenant gate, as an agent sees it", () => {
  it("reads the state and reason the gate names", () => {
    const r = tenantLifecycleRefusal(gate("pending_deletion"));
    expect(r).toEqual({
      erpStatus: "pending_deletion",
      reason: "tenant_writes_blocked",
      detail: "This workspace is pending_deletion.",
    });
    expect(gate("suspended").code).toBe(TENANT_LIFECYCLE_PROBLEM);
  });

  it("is not fooled by an ordinary RBAC 403, which is what the relay used to confuse it with", () => {
    expect(tenantLifecycleRefusal(toErpError(403, { error: "forbidden", detail: "no role" }))).toBeNull();
    expect(tenantLifecycleRefusal(new Error("boom"))).toBeNull();
  });

  it("reads `tenantStatus: null` (not provisioned) as no state rather than guessing one", () => {
    expect(tenantLifecycleRefusal(gate(null))?.erpStatus).toBeNull();
  });
});

describe("classifyProbeError — what one empty proposal POST says about the tenant", () => {
  it("open: the handler refused the empty body, so the request was past the gate", () => {
    expect(classifyProbeError(toErpError(400, { error: "invalid_request", detail: "Required" })).state).toBe("open");
    // A bearer credential (service token) reaches the handler and is told it is not an agent.
    expect(classifyProbeError(toErpError(403, { error: "not_an_agent", detail: "x" })).state).toBe("open");
  });

  it("writes_blocked for each state that blocks writes, naming it", () => {
    for (const s of ["suspended", "archived", "pending_deletion"] as const) {
      const o = classifyProbeError(gate(s));
      expect(o).toMatchObject({ state: "writes_blocked", erpStatus: s, reason: "tenant_writes_blocked" });
    }
  });

  it("reads_blocked for a deleted tenant", () => {
    expect(classifyProbeError(gate("deleted", false))).toMatchObject({ state: "reads_blocked", erpStatus: "deleted" });
  });

  it("key_refused for a 401, and for an identity refusal caused by one — never a deletion", () => {
    expect(classifyProbeError(toErpError(401, { error: "unauthorized" })).state).toBe("key_refused");
    const refused = new AgentIdentityRefusedError(TENANT, "the ERP did not accept the agent key", "key_not_accepted");
    expect(classifyProbeError(refused)).toMatchObject({ state: "key_refused", erpStatus: null });
  });

  it("unknown for an identity refusal that is about the CRM's configuration, not the tenant", () => {
    const o = classifyProbeError(new AgentIdentityRefusedError(TENANT, "holds erp_admin", "refused_role"));
    expect(o).toMatchObject({ state: "unknown", reason: "agent_identity_refused_role" });
  });

  it("unknown for the gate's own 503, a 5xx, a non-gate 403, and a network failure", () => {
    expect(
      classifyProbeError(
        toErpError(503, {
          type: "https://crossengin.dev/problems/tenant-status-unavailable",
          title: "Workspace state unavailable",
          status: 503,
          reason: "tenant_status_unavailable",
        }),
      ).state,
    ).toBe("unknown");
    expect(classifyProbeError(toErpError(500, { error: "write_failed" })).state).toBe("unknown");
    expect(classifyProbeError(toErpError(403, { error: "forbidden" })).state).toBe("unknown");
    expect(classifyProbeError(new TypeError("fetch failed")).state).toBe("unknown");
    expect(classifyProbeError(gate(null)).state).toBe("unknown");
  });

  it("bounds the detail, so a long body cannot overflow the column it lands in", () => {
    const o = classifyProbeError(new Error("x".repeat(5000)));
    expect(o.detail.length).toBeLessThanOrEqual(400);
  });
});

describe("standingFromWriteError — what a relay write that failed says about the tenant", () => {
  it("holds on the gate's refusal and on a key the ERP no longer accepts", () => {
    expect(standingFromWriteError(gate("suspended"))?.state).toBe("writes_blocked");
    expect(
      standingFromWriteError(new AgentIdentityRefusedError(TENANT, "401", "key_not_accepted"))?.state,
    ).toBe("key_refused");
  });

  it("says nothing about the tenant for a failure that is about the write", () => {
    expect(standingFromWriteError(toErpError(400, { error: "invalid_request" }))).toBeNull();
    expect(standingFromWriteError(toErpError(422, { error: "validation_failed" }))).toBeNull();
    expect(standingFromWriteError(toErpError(403, { error: "forbidden" }))).toBeNull();
    // A plain 401 on a write stays the relay's transient retry: an expired service token is a
    // refresh away, and an agent's identity check re-asks within five minutes.
    expect(standingFromWriteError(toErpError(401, { error: "unauthorized" }))).toBeNull();
    expect(standingFromWriteError(new AgentIdentityRefusedError(TENANT, "admin", "refused_role"))).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// The client half: the probe and the rotation check, against a fake ERP.
// ---------------------------------------------------------------------------------------------

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

function json(status: number, body: unknown) {
  return { status, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(body)) };
}

function erp(reply: (call: Call) => { status: number; body: unknown }): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = (url, init) => {
    const call: Call = { url, method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) };
    calls.push(call);
    const r = reply(call);
    return Promise.resolve(json(r.status, r.body));
  };
  return { fetch, calls };
}

const selfOf = (agentId: string, roles = ["erp_viewer", "warehouse_clerk"]) => ({
  agentId,
  name: "CRM",
  roles,
  automaticWrites: [],
});

function rotatingCredential(candidate: { agentId: string; key: string | null } | null): TenantCredential {
  return {
    authorization: () => Promise.resolve({ scheme: "agent_key" as const, key: KEY }),
    candidateAuthorization: () => Promise.resolve(candidate),
  } as TenantCredential;
}

describe("ErpClient.probeWritePath", () => {
  it("POSTs an empty proposal with the current key and reads the handler's 400 as open", async () => {
    const { fetch, calls } = erp((c) =>
      c.url.endsWith("/v1/agent/self")
        ? { status: 200, body: selfOf(AGENT) }
        : { status: 400, body: { error: "invalid_request", detail: "Required" } },
    );
    const client = new ErpClient({ baseUrl: "https://erp.example", credential: rotatingCredential(null), fetch });
    const probe = await client.probeWritePath(TENANT);
    expect(probe).toMatchObject({ agentId: AGENT, observation: { state: "open" } });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("https://erp.example/v1/agent/proposals");
    expect(post.body).toBe("{}");
    expect(post.headers["x-api-key"]).toBe(KEY);
  });

  it("reads the gate's refusal and never throws", async () => {
    const { fetch } = erp((c) =>
      c.url.endsWith("/v1/agent/self")
        ? { status: 200, body: selfOf(AGENT) }
        : {
            status: 403,
            body: {
              type: "https://crossengin.dev/problems/tenant-lifecycle-state",
              title: "Workspace unavailable",
              status: 403,
              detail: "This workspace is queued for deletion; it is read-only until the erasure runs.",
              tenantStatus: "pending_deletion",
              reason: "tenant_writes_blocked",
            },
          },
    );
    const client = new ErpClient({ baseUrl: "https://erp.example", credential: rotatingCredential(null), fetch });
    const probe = await client.probeWritePath(TENANT);
    expect(probe.observation).toMatchObject({ state: "writes_blocked", erpStatus: "pending_deletion" });
  });

  it("reads a 401 on the identity check as a key the ERP no longer accepts", async () => {
    const { fetch } = erp(() => ({ status: 401, body: { error: "unauthorized" } }));
    const client = new ErpClient({ baseUrl: "https://erp.example", credential: rotatingCredential(null), fetch });
    expect((await client.probeWritePath(TENANT)).observation.state).toBe("key_refused");
  });
});

describe("ErpClient.verifyNextAgent — the rotation overlap (docs/ADR-0008)", () => {
  it("answers none when nothing is staged, or the credential cannot rotate", async () => {
    const { fetch, calls } = erp(() => ({ status: 200, body: selfOf(AGENT) }));
    expect(await new ErpClient({ baseUrl: "https://erp.example", credential: rotatingCredential(null), fetch }).verifyNextAgent(TENANT)).toEqual({ kind: "none" });
    const bearer: TenantCredential = { token: () => Promise.resolve("t") };
    expect(await new ErpClient({ baseUrl: "https://erp.example", credential: bearer, fetch }).verifyNextAgent(TENANT)).toEqual({ kind: "none" });
    expect(calls).toHaveLength(0);
  });

  it("refuses, sending nothing, when the staged agent has no key loaded", async () => {
    const { fetch, calls } = erp(() => ({ status: 200, body: selfOf(NEXT) }));
    const client = new ErpClient({ baseUrl: "https://erp.example", credential: rotatingCredential({ agentId: NEXT, key: null }), fetch });
    const check = await client.verifyNextAgent(TENANT);
    expect(check).toMatchObject({ kind: "refused", agentId: NEXT });
    expect(calls).toHaveLength(0);
  });

  it("verifies the NEXT key on the self route only, and returns the roles", async () => {
    const { fetch, calls } = erp(() => ({ status: 200, body: selfOf(NEXT) }));
    const client = new ErpClient({
      baseUrl: "https://erp.example",
      credential: rotatingCredential({ agentId: NEXT, key: NEXT_KEY }),
      fetch,
    });
    const check = await client.verifyNextAgent(TENANT);
    expect(check).toMatchObject({ kind: "verified", agentId: NEXT, self: { roles: ["erp_viewer", "warehouse_clerk"] } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://erp.example/v1/agent/self");
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers["x-api-key"]).toBe(NEXT_KEY);
    expect(calls[0]!.headers["x-tenant-id"]).toBe(TENANT);
    expect(calls[0]!.headers["authorization"]).toBeUndefined();
  });

  it("refuses a next agent holding an administrator role, and one the ERP answers for as somebody else", async () => {
    const admin = erp(() => ({ status: 200, body: selfOf(NEXT, ["erp_viewer", "erp_admin"]) }));
    const c1 = new ErpClient({ baseUrl: "https://erp.example", credential: rotatingCredential({ agentId: NEXT, key: NEXT_KEY }), fetch: admin.fetch });
    const r1 = await c1.verifyNextAgent(TENANT);
    expect(r1.kind).toBe("refused");
    expect(r1.kind === "refused" && r1.detail).toContain("erp_admin");

    const other = erp(() => ({ status: 200, body: selfOf(AGENT) }));
    const c2 = new ErpClient({ baseUrl: "https://erp.example", credential: rotatingCredential({ agentId: NEXT, key: NEXT_KEY }), fetch: other.fetch });
    expect((await c2.verifyNextAgent(TENANT)).kind).toBe("refused");
  });

  it("refuses a 401 and reports a network failure as unreachable — not a refusal", async () => {
    const denied = erp(() => ({ status: 401, body: { error: "unauthorized" } }));
    const c1 = new ErpClient({ baseUrl: "https://erp.example", credential: rotatingCredential({ agentId: NEXT, key: NEXT_KEY }), fetch: denied.fetch });
    expect((await c1.verifyNextAgent(TENANT)).kind).toBe("refused");

    const broken: FetchLike = () => Promise.reject(new TypeError("fetch failed"));
    const c2 = new ErpClient({ baseUrl: "https://erp.example", credential: rotatingCredential({ agentId: NEXT, key: NEXT_KEY }), fetch: broken });
    expect((await c2.verifyNextAgent(TENANT)).kind).toBe("unreachable");
  });

  it("refuses a staged key that names another tenant, without sending it", async () => {
    const { fetch, calls } = erp(() => ({ status: 200, body: selfOf(NEXT) }));
    const foreign = `cea_22222222-2222-4222-8222-222222222222_${NEXT}_${"B".repeat(43)}`;
    const client = new ErpClient({ baseUrl: "https://erp.example", credential: rotatingCredential({ agentId: NEXT, key: foreign }), fetch });
    expect((await client.verifyNextAgent(TENANT)).kind).toBe("refused");
    expect(calls).toHaveLength(0);
  });
});
