/**
 * The CRM as an ERP AGENT (CrossEngin ADR-0501, ADR-0502).
 *
 * WHY THIS EXISTS. The shipped ERP runs `--credential-login`, and its CLI refuses
 * `--jwks-url` beside it ("mutually exclusive") — so the CRM's own Ed25519 service token,
 * which reached the ERP through a JWKS the ERP fetched from us, has no way into a
 * deployment that ships. What the shipped ERP DOES offer an automated caller is an agent:
 * an identity an ERP administrator creates per tenant at `/v1/admin/agents`, with its own
 * roles and a token `cea_<tenant>_<agent>_<secret>` sent as `x-api-key`. Every record and
 * audit row names the agent, and the ERP — not the CRM — decides what the agent may do
 * alone: reads automatically, `create`/`update` only under an explicit per-`Entity.action`
 * grant, `delete` and every `transition` never without a person.
 *
 * THE ISOLATION RULE, which is the owner's and the reason several things below refuse
 * rather than warn. CRM users — pharma reps — must not be able to reach the ERP. They sign
 * in through their own identity provider, which the ERP does not trust, and the CRM never
 * forwards their token. This module adds the third leg: the CRM's own ERP identity may not
 * be an administrator, because an administrator identity inside a process that also serves
 * reps is one bug away from being the reps' identity. So an agent whose ERP roles include
 * one of `CRM_REFUSED_ERP_ROLES` is refused before a single record is read or written.
 */

/** The prefix the ERP mints every agent token with (`AGENT_TOKEN_PREFIX`). */
export const AGENT_KEY_PREFIX = "cea_";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/**
 * The ERP's own grammar (`agent-identity.ts` `TOKEN_RE`): two lowercase uuids and a 43-char
 * base64url secret. Checked here so a truncated paste or a stray quote is refused by name at
 * boot instead of surfacing as a 401 on the first ERP call.
 */
const AGENT_KEY_RE = new RegExp(`^${AGENT_KEY_PREFIX}(${UUID})_(${UUID})_([A-Za-z0-9_-]{43})$`);

/**
 * ERP roles the CRM refuses to act as, whatever the configuration says.
 *
 * `erp_admin` is the role the shipped ERP compose passes to `--admin-role`,
 * `--agent-admin-role`, `--ai-design-role` and `--job-actor-role`: it can create agents,
 * change tenant settings and approve the agent's own proposals. `platform_admin` provisions
 * and deletes tenants. Neither is needed for anything the CRM does (see the operation table
 * in docs/ADR-0002), and either would make the CRM's ERP identity strictly more powerful than
 * the people who are supposed to approve its requests.
 */
export const CRM_REFUSED_ERP_ROLES: readonly string[] = ["erp_admin", "platform_admin"];

/** Which credential an ERP request carries. */
export type ErpAuthorization =
  | { readonly scheme: "bearer"; readonly token: string }
  | { readonly scheme: "agent_key"; readonly key: string };

/** The ids an agent key names. Never carries the secret, so it is safe to log. */
export interface AgentKeyIdentity {
  readonly tenantId: string;
  readonly agentId: string;
}

/** The ids an agent key names, or `null` when it is not a well-formed agent key. */
export function parseAgentKey(key: string): AgentKeyIdentity | null {
  const m = AGENT_KEY_RE.exec(key);
  return m === null ? null : { tenantId: m[1] as string, agentId: m[2] as string };
}

/**
 * A credential was about to be sent somewhere it does not belong, so it was not sent.
 *
 * Not an `ErpError`: the ERP never saw the request, and dressing this up as one of its
 * answers would make a CRM misconfiguration read as an ERP refusal.
 */
export class CredentialRoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialRoutingError";
  }
}

/**
 * The ERP identity behind an agent key is one the CRM will not act as, or could not be
 * confirmed. Every ERP call for that tenant is refused until it is fixed in the ERP.
 */
export class AgentIdentityRefusedError extends Error {
  readonly tenantId: string;
  /**
   * WHY it was refused, for a caller that must act differently on each (docs/ADR-0008): a key the
   * ERP does not accept (401 — suspended, revoked, rotated, or its tenant erased) is a fact about
   * the KEY, while an administrator role or a different agent answering is a fact about the CRM's
   * configuration. Not named `cause`, which `Error` already owns.
   */
  readonly ground: AgentRefusalGround;
  constructor(tenantId: string, message: string, ground: AgentRefusalGround = "refused_role") {
    super(`ERP agent for tenant ${tenantId} refused: ${message}`);
    this.name = "AgentIdentityRefusedError";
    this.tenantId = tenantId;
    this.ground = ground;
  }
}

/** The reasons an agent identity is refused. */
export type AgentRefusalGround = "key_not_accepted" | "refused_role" | "wrong_agent";

/** What `GET /v1/agent/self` says about the agent, minus the autonomy table. */
export interface AgentSelf {
  readonly agentId: string;
  readonly name: string;
  readonly roles: readonly string[];
  /** `Entity.create` / `Entity.update` the agent may do without a person. */
  readonly automaticWrites: readonly string[];
}

/** Strict read of the self route: a shape we do not recognise is not an identity we confirmed. */
export function parseAgentSelf(body: unknown): AgentSelf | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  const strings = (v: unknown): readonly string[] | null =>
    Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
  const roles = strings(b["roles"]);
  const writes = strings(b["automaticWrites"]);
  if (typeof b["agentId"] !== "string" || typeof b["name"] !== "string" || roles === null || writes === null) {
    return null;
  }
  return { agentId: b["agentId"], name: b["name"], roles, automaticWrites: writes };
}

/**
 * Decides whether the CRM may act as this agent for this tenant. Pure, so the rule is
 * asserted without a server.
 */
export function checkAgentIdentity(
  tenantId: string,
  expected: AgentKeyIdentity,
  self: AgentSelf,
  refused: readonly string[] = CRM_REFUSED_ERP_ROLES,
): AgentIdentityRefusedError | null {
  if (self.agentId.toLowerCase() !== expected.agentId.toLowerCase()) {
    return new AgentIdentityRefusedError(
      tenantId,
      `the ERP answered for agent ${self.agentId}, but the key names agent ${expected.agentId}`,
      "wrong_agent",
    );
  }
  const tooBroad = self.roles.filter((r) => refused.includes(r));
  if (tooBroad.length > 0) {
    return new AgentIdentityRefusedError(
      tenantId,
      `agent ${self.agentId} (${self.name}) holds ${tooBroad.join(", ")}, which the CRM refuses to act as ` +
        `(CRM_REFUSED_ERP_ROLES). An ERP administrator must give the agent narrower roles at ` +
        `/v1/admin/agents/${self.agentId}/policy — see docs/ADR-0002 for the set the CRM needs.`,
      "refused_role",
    );
  }
  return null;
}

/** Proposal statuses the ERP stores (`AGENT_PROPOSAL_STATUSES`). */
export type AgentProposalStatus = "pending" | "approved" | "failed" | "rejected" | "withdrawn" | "expired";

/** An agent's request for a person's approval, as `GET /v1/agent/proposals` returns it. */
export interface AgentProposal {
  readonly id: string;
  readonly operationId: string;
  readonly params: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>> | null;
  readonly rationale: string;
  readonly status: AgentProposalStatus;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decisionNote: string | null;
  readonly resultStatus: number | null;
  readonly resultError: string | null;
  readonly resultRecordId: string | null;
  readonly createdAt: string;
}

const PROPOSAL_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "approved",
  "failed",
  "rejected",
  "withdrawn",
  "expired",
]);

/** Strict read of one proposal; `null` for anything that is not one. */
export function parseAgentProposal(row: unknown): AgentProposal | null {
  if (typeof row !== "object" || row === null) return null;
  const r = row as Record<string, unknown>;
  const str = (k: string): string | null => (typeof r[k] === "string" ? (r[k] as string) : null);
  const strOrNull = (k: string): string | null | undefined =>
    r[k] === null || r[k] === undefined ? null : typeof r[k] === "string" ? (r[k] as string) : undefined;
  const id = str("id");
  const operationId = str("operationId");
  const status = str("status");
  const rationale = str("rationale");
  const expiresAt = str("expiresAt");
  const createdAt = str("createdAt");
  const params = r["params"];
  const body = r["body"];
  const decidedAt = strOrNull("decidedAt");
  const decisionNote = strOrNull("decisionNote");
  const resultError = strOrNull("resultError");
  const resultRecordId = strOrNull("resultRecordId");
  const resultStatus = r["resultStatus"];
  if (
    id === null ||
    operationId === null ||
    status === null ||
    !PROPOSAL_STATUSES.has(status) ||
    rationale === null ||
    expiresAt === null ||
    createdAt === null ||
    typeof params !== "object" ||
    params === null ||
    Array.isArray(params) ||
    !(body === null || (typeof body === "object" && !Array.isArray(body))) ||
    decidedAt === undefined ||
    decisionNote === undefined ||
    resultError === undefined ||
    resultRecordId === undefined ||
    !(resultStatus === null || resultStatus === undefined || typeof resultStatus === "number")
  ) {
    return null;
  }
  return {
    id,
    operationId,
    params: params as Record<string, string>,
    body: body as Record<string, unknown> | null,
    rationale,
    status: status as AgentProposalStatus,
    expiresAt,
    decidedAt,
    decisionNote,
    resultStatus: typeof resultStatus === "number" ? resultStatus : null,
    resultError,
    resultRecordId,
    createdAt,
  };
}

/** What `POST /v1/agent/proposals` takes: the exact request the agent was refused. */
export interface AgentProposalRequest {
  readonly operationId: string;
  readonly params: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>> | null;
  readonly rationale: string;
}

/** The ERP refusal codes an agent can meet, by name, so no caller spells them twice. */
export const AGENT_REFUSAL = {
  /** A `create`/`update` the agent is not granted, or any `delete`/`transition`. File a proposal. */
  approvalRequired: "agent_approval_required",
  /** Not an entity route: no agent may do it, approved or not. */
  personOnly: "agent_person_only",
  /** The agent was suspended or revoked, or its policy could not be read. */
  inactive: "agent_inactive",
  /** Filing refused: the agent's own roles do not permit the act, so a person may not be asked either. */
  proposalNotPermitted: "proposal_not_permitted",
  /** Filing refused: the agent may already do this alone. */
  proposalNotNeeded: "proposal_not_needed",
  /** Filing refused: 50 requests already waiting. */
  proposalQueueFull: "proposal_queue_full",
  /** Filing refused: the path parameters do not match the route. */
  proposalParamsMismatch: "proposal_params_mismatch",
  /** Filing refused: the operation is not an entity route this ERP serves. */
  proposalOperationUnknown: "proposal_operation_unknown",
} as const;
