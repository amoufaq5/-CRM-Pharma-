import { randomUUID } from "node:crypto";

import {
  AGENT_KEY_PREFIX,
  AgentIdentityRefusedError,
  CredentialRoutingError,
  checkAgentIdentity,
  parseAgentKey,
  parseAgentProposal,
  parseAgentSelf,
  type AgentProposal,
  type AgentProposalRequest,
  type AgentSelf,
  type ErpAuthorization,
} from "./agent.js";
import { toErpError, ErpError } from "./problems.js";
import { classifyProbeError, type ErpStandingObservation } from "./standing.js";
import { TenantSchema, UiSchemaSchema, type UiSchema } from "./ui-schema.js";

/** Injected so tests need no network and no server. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/**
 * Mints the credential for one tenant's ERP calls.
 *
 * ADR-0001 item 10: the CRM holds ONE service credential per tenant and never
 * forwards a user's token, because the ERP cannot scope a read to a rep — ABAC
 * is declared and never enforced, so any role sees every row in the tenant
 * (report R2). User-level authorisation happens in the CRM.
 *
 * Implementations mint a short-lived Ed25519 JWT. Ed25519 is not a preference:
 * the ERP's JWKS parser keeps only `kty=OKP, crv=Ed25519` and silently drops
 * everything else, so an RS256 issuer yields zero usable keys and every request
 * 401s.
 */
export type TenantCredential = BearerTenantCredential | AuthorizingTenantCredential;

/** The original shape: a bearer token per tenant (the Ed25519 service token, or the dev `ERP_TOKEN`). */
export interface BearerTenantCredential {
  /** A bearer token for this tenant. Called per request; implementations cache. */
  token(tenantId: string): Promise<string>;
}

/**
 * A credential that decides PER TENANT which scheme it presents — an ERP agent key sent as
 * `x-api-key`, or a bearer token (docs/ADR-0002). The client never chooses a header itself:
 * the scheme comes from here, and nothing a caller of this client passes can add one.
 */
export interface AuthorizingTenantCredential {
  authorization(tenantId: string): Promise<ErpAuthorization>;
}

/**
 * A credential that can also present the agent a key ROTATION is moving to (docs/ADR-0008).
 *
 * Separate from `authorization` so the next key can never be used by accident for a record
 * request: only `verifyNextAgent` asks for it, and only to read `GET /v1/agent/self`.
 *
 * Answers `null` when no rotation is staged, and `{agentId, key: null}` when one is staged but
 * this process holds no key for it — two different facts an operator acts on differently.
 */
export interface CandidateTenantCredential {
  candidateAuthorization(
    tenantId: string,
  ): Promise<{ readonly agentId: string; readonly key: string | null } | null>;
}

function isCandidateCredential(c: TenantCredential): c is TenantCredential & CandidateTenantCredential {
  return "candidateAuthorization" in c && typeof (c as { candidateAuthorization?: unknown }).candidateAuthorization === "function";
}

/** What one look at the agent a rotation is moving to found. Never carries the key. */
export type NextAgentCheck =
  | { readonly kind: "none" }
  | { readonly kind: "verified"; readonly agentId: string; readonly self: AgentSelf }
  | { readonly kind: "refused"; readonly agentId: string; readonly detail: string }
  | { readonly kind: "unreachable"; readonly agentId: string; readonly detail: string };

/** What the write probe found, and with which agent it asked. */
export interface WriteProbe {
  readonly observation: ErpStandingObservation;
  /** The agent whose key carried the probe, or null for a bearer credential. */
  readonly agentId: string | null;
}

function authorizationOf(credential: TenantCredential, tenantId: string): Promise<ErpAuthorization> {
  if ("authorization" in credential) return credential.authorization(tenantId);
  return credential.token(tenantId).then((token) => ({ scheme: "bearer" as const, token }));
}

/** What the client learned about an agent when it confirmed one, for a boot or status log. */
export interface AgentIdentityEvent {
  readonly tenantId: string;
  readonly agentId: string;
  readonly name: string;
  readonly roles: readonly string[];
  readonly automaticWrites: readonly string[];
}

export interface ErpClientOptions {
  readonly baseUrl: string;
  readonly credential: TenantCredential;
  readonly fetch: FetchLike;
  /** Per-tenant schema cache TTL. Default 5 minutes. */
  readonly schemaTtlMs?: number;
  readonly now?: () => number;
  /** Bounds a single request. Default 15s. */
  readonly timeoutMs?: number;
  /**
   * Called when the gateway answers a write with a REPLAY it has no body for, and this
   * client therefore asks again under a fresh key. One call per occurrence.
   *
   * Observability only — the retry happens either way. It exists because this is the one
   * place the client issues a request the caller did not ask for, and "each ambiguous write
   * costs exactly one extra request" has to be assertable rather than promised.
   */
  readonly onIdempotentReplay?: (info: { readonly method: string; readonly path: string; readonly status: number }) => void;
  /**
   * How long a confirmed agent identity is trusted before `GET /v1/agent/self` is asked
   * again. Default 5 minutes — the same window as the schema cache, and long enough that the
   * check costs one request per tenant per window rather than one per call.
   */
  readonly agentIdentityTtlMs?: number;
  /** Called once each time an agent identity is (re)confirmed. Carries ids and roles, never the key. */
  readonly onAgentIdentity?: (event: AgentIdentityEvent) => void;
}

export interface ListOptions {
  readonly filters?: ReadonlyArray<{ field: string; op?: string; value: string | readonly string[] }>;
  readonly sort?: { field: string; direction?: "asc" | "desc" };
  readonly search?: string;
  readonly fields?: readonly string[];
  readonly limit?: number;
  readonly cursor?: string | null;
}

export interface ListPage<T = Record<string, unknown>> {
  readonly data: readonly T[];
  readonly nextCursor: string | null;
}

const DEFAULT_SCHEMA_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15_000;

/** The ERP's hard ceiling (`MAX_PAGE_SIZE`); asking for more is silently clamped. */
export const MAX_PAGE_SIZE = 500;

/**
 * The ACL's HTTP client for the CrossEngin ERP.
 *
 * Every read and write in the CRM goes through here. It is deliberately
 * opinionated about the ERP's sharp edges rather than transparent to them:
 * slugs come from the served schema, filters are validated before they are sent,
 * both error shapes normalise to one `ErpError`, and pagination follows the
 * keyset cursor rather than trusting a caller's page arithmetic.
 */
export class ErpClient {
  private readonly baseUrl: string;
  private readonly schemaTtlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly schemas = new Map<string, TenantSchema>();
  /** De-duplicates concurrent schema fetches for the same tenant. */
  private readonly inflight = new Map<string, Promise<TenantSchema>>();
  private readonly agentIdentityTtlMs: number;
  /**
   * Confirmed agent identities, keyed by tenant and the agent the key names. The KEY ITSELF is
   * not a map key: a structure holding secrets as keys is one `console.log(map)` from a leak.
   */
  private readonly agents = new Map<string, { readonly self: AgentSelf; readonly at: number }>();
  private readonly agentInflight = new Map<string, Promise<AgentSelf>>();

  constructor(private readonly options: ErpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.schemaTtlMs = options.schemaTtlMs ?? DEFAULT_SCHEMA_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.agentIdentityTtlMs = options.agentIdentityTtlMs ?? DEFAULT_SCHEMA_TTL_MS;
  }

  /**
   * This tenant's served schema, cached for `schemaTtlMs`.
   *
   * Per tenant because `--per-tenant-manifests` is on (ADR-0001 Q11): a tenant
   * on a custom manifest is served a different entity set, and from the JSONB
   * store rather than typed tables.
   */
  async schema(tenantId: string): Promise<TenantSchema> {
    const cached = this.schemas.get(tenantId);
    if (cached !== undefined && this.now() - cached.fetchedAt < this.schemaTtlMs) return cached;

    const pending = this.inflight.get(tenantId);
    if (pending !== undefined) return pending;

    const fetching = (async (): Promise<TenantSchema> => {
      try {
        const body = await this.request(tenantId, "GET", "/v1/meta/schema");
        const parsed = UiSchemaSchema.parse(body);
        const fresh = new TenantSchema(tenantId, parsed, this.now());
        this.schemas.set(tenantId, fresh);
        return fresh;
      } finally {
        this.inflight.delete(tenantId);
      }
    })();
    this.inflight.set(tenantId, fetching);
    return fetching;
  }

  /** Drops the cached schema, forcing a refetch. For tests and for a manifest activation. */
  invalidateSchema(tenantId?: string): void {
    if (tenantId === undefined) this.schemas.clear();
    else this.schemas.delete(tenantId);
  }

  async list<T = Record<string, unknown>>(
    tenantId: string,
    entity: string,
    options: ListOptions = {},
  ): Promise<ListPage<T>> {
    const schema = await this.schema(tenantId);
    const query = this.buildListQuery(schema, entity, options);
    const body = await this.request(
      tenantId,
      "GET",
      `/v1/${schema.slugFor(entity)}${query}`,
    );
    return parseListPage<T>(body);
  }

  /**
   * Every page of a list, following the keyset cursor.
   *
   * A generator rather than an array: a full product catalogue or account list
   * is a snapshot refresh, and materialising it costs memory for no benefit when
   * the caller is writing rows as they arrive.
   */
  async *listAll<T = Record<string, unknown>>(
    tenantId: string,
    entity: string,
    options: ListOptions = {},
  ): AsyncGenerator<T, void, undefined> {
    let cursor: string | null = options.cursor ?? null;
    do {
      const page: ListPage<T> = await this.list<T>(tenantId, entity, { ...options, cursor });
      for (const record of page.data) yield record;
      cursor = page.nextCursor;
    } while (cursor !== null);
  }

  async get<T = Record<string, unknown>>(
    tenantId: string,
    entity: string,
    id: string,
  ): Promise<T | null> {
    const schema = await this.schema(tenantId);
    try {
      return (await this.request(tenantId, "GET", `/v1/${schema.slugFor(entity)}/${encodeURIComponent(id)}`)) as T;
    } catch (err) {
      if (err instanceof ErpError && err.kind === "not_found") return null;
      throw err;
    }
  }

  /**
   * Creates a record, sending `id` when the caller supplies one.
   *
   * The ERP's `resolveRecordId` accepts a client-supplied id matching
   * `^[A-Za-z0-9_-]{1,200}$`, and every entity is unique on
   * `(tenant_id, entity, record_id)`. That database constraint is what makes a
   * retry safe — NOT the `Idempotency-Key` header, whose store is in-memory in
   * the deployed binary, dies on restart and does not span instances (report
   * R6). The header is still sent, as belt and braces.
   */
  async create<T = Record<string, unknown>>(
    tenantId: string,
    entity: string,
    record: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<T> {
    const schema = await this.schema(tenantId);
    return (await this.request(
      tenantId,
      "POST",
      `/v1/${schema.slugFor(entity)}`,
      record,
      idempotencyKey,
    )) as T;
  }

  async update<T = Record<string, unknown>>(
    tenantId: string,
    entity: string,
    id: string,
    patch: Record<string, unknown>,
  ): Promise<T> {
    const schema = await this.schema(tenantId);
    return (await this.request(
      tenantId,
      "PATCH",
      `/v1/${schema.slugFor(entity)}/${encodeURIComponent(id)}`,
      patch,
    )) as T;
  }

  /**
   * Drives a lifecycle transition (`POST /v1/<slug>/{id}/<transition>`).
   *
   * The transition name is checked against the served schema first: an unknown
   * one is a 404 from the gateway, which is indistinguishable from a missing
   * record and sends the relay down a retry path for something that will never
   * succeed.
   */
  async transition<T = Record<string, unknown>>(
    tenantId: string,
    entity: string,
    id: string,
    transition: string,
    body: Record<string, unknown> = {},
    idempotencyKey?: string,
  ): Promise<T> {
    const schema = await this.schema(tenantId);
    const ent = schema.entity(entity);
    if (!ent.transitions.some((t) => t.name === transition)) {
      throw new ErpError(
        "not_found",
        404,
        "unknown_transition",
        `${entity} has no transition ${JSON.stringify(transition)}. ` +
          `Available: ${ent.transitions.map((t) => t.name).join(", ") || "(none)"}`,
        null,
      );
    }
    return (await this.request(
      tenantId,
      "POST",
      `/v1/${ent.slug}/${encodeURIComponent(id)}/${transition}`,
      body,
      idempotencyKey,
    )) as T;
  }

  /**
   * Reads a tenant's deletion receipts — `GET /v1/platform/tenants/{id}/tombstones`.
   *
   * The ONE platform-scoped route this client speaks to, and the one read the CRM makes about
   * a tenant rather than about its records. It is here rather than behind a generic
   * "GET any path" because knowing the ERP's URLs is this package's whole job: a caller that
   * could name its own path could name an entity table, which ADR-0001 forbids.
   *
   * Returns the parsed body and throws `ErpError` on anything else, exactly like every other
   * method — the classifier in `tombstones.ts` is what turns both outcomes into a verdict,
   * because "the ERP refused to tell us" is an answer the caller has to handle and not an
   * exception it should swallow.
   *
   * No `Idempotency-Key`: this is a GET, so the replay path the other methods guard against
   * cannot apply, and sending one would put a read into a store that never evicts.
   */
  async tenantTombstones(tenantId: string): Promise<unknown> {
    return await this.request(
      tenantId,
      "GET",
      `/v1/platform/tenants/${encodeURIComponent(tenantId)}/tombstones`,
    );
  }

  /**
   * The agent's own policy — `GET /v1/agent/self`, one of the three non-entity routes the
   * ERP lets an agent call on its own. Refused (403 `not_an_agent`) for a bearer credential.
   *
   * Asking it does NOT go through the identity check below, which is built on it.
   */
  async agentSelf(tenantId: string): Promise<AgentSelf> {
    const body = await this.request(tenantId, "GET", "/v1/agent/self", undefined, undefined, { skipAgentCheck: true });
    const self = parseAgentSelf(body);
    if (self === null) {
      throw new ErpError("unknown", 200, "malformed_agent_self", "GET /v1/agent/self answered a body that is not an agent policy", body);
    }
    return self;
  }

  /**
   * The agent's own requests for a person's approval — `GET /v1/agent/proposals`, which
   * answers the pending ones (up to 200) and the 50 most recently decided. A row that does
   * not parse is DROPPED from the answer and counted, not guessed at: a proposal we cannot
   * read is not one we may settle an outbox row on.
   */
  async agentProposals(
    tenantId: string,
  ): Promise<{ readonly pending: readonly AgentProposal[]; readonly decided: readonly AgentProposal[]; readonly unreadable: number }> {
    const body = await this.request(tenantId, "GET", "/v1/agent/proposals");
    if (typeof body !== "object" || body === null) {
      throw new ErpError("unknown", 200, "malformed_agent_proposals", "GET /v1/agent/proposals answered a non-object", body);
    }
    const b = body as Record<string, unknown>;
    let unreadable = 0;
    const read = (v: unknown): AgentProposal[] => {
      if (!Array.isArray(v)) {
        unreadable += 1;
        return [];
      }
      const out: AgentProposal[] = [];
      for (const row of v) {
        const p = parseAgentProposal(row);
        if (p === null) unreadable += 1;
        else out.push(p);
      }
      return out;
    };
    return { pending: read(b["pending"]), decided: read(b["decided"]), unreadable };
  }

  /**
   * Files the exact request the ERP refused with `agent_approval_required`, for a person to
   * approve in the ERP's inbox (`POST /v1/agent/proposals`). An identical waiting request is
   * answered with the existing one (`existing: true`) rather than filed twice — that dedupe
   * is the ERP's, over the request's digest, and is what makes a retry of this call safe.
   */
  async fileAgentProposal(
    tenantId: string,
    request: AgentProposalRequest,
  ): Promise<{ readonly proposal: AgentProposal; readonly existing: boolean }> {
    const body = await this.request(tenantId, "POST", "/v1/agent/proposals", {
      operationId: request.operationId,
      params: request.params,
      body: request.body,
      rationale: request.rationale,
    });
    const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const proposal = parseAgentProposal(b["proposal"]);
    if (proposal === null) {
      throw new ErpError("unknown", 200, "malformed_agent_proposal", "POST /v1/agent/proposals answered no readable proposal", body);
    }
    return { proposal, existing: b["existing"] === true };
  }

  /**
   * Asks whether this tenant can take writes in the ERP — without writing (docs/ADR-0008).
   *
   * `POST /v1/agent/proposals` with an EMPTY body. The ERP's tenant-status gate wraps that route,
   * so a suspended, archived, pending-deletion or deleted tenant is refused by the gate with its
   * state named; an open tenant gets past the gate to the handler, which refuses the empty body
   * `400 invalid_request` before storing anything. Either answer is the information, and neither
   * leaves a record behind.
   *
   * Goes through the normal identity check, so a key the ERP no longer accepts surfaces here as
   * `key_refused` even when no relay write is waiting. Never throws.
   */
  async probeWritePath(tenantId: string): Promise<WriteProbe> {
    let agentId: string | null = null;
    try {
      const auth = await authorizationOf(this.options.credential, tenantId);
      if (auth.scheme === "agent_key") agentId = parseAgentKey(auth.key)?.agentId ?? null;
      await this.request(tenantId, "POST", "/v1/agent/proposals", {});
      // A 2xx would mean the ERP accepted an empty proposal, which it never has; read it as "past
      // the gate", which is all the probe asks.
      return {
        agentId,
        observation: { state: "open", erpStatus: null, reason: "probe_accepted", detail: "the ERP accepted the probe" },
      };
    } catch (err) {
      return { agentId, observation: classifyProbeError(err) };
    }
  }

  /**
   * Presents the key of the agent a rotation is moving to, and checks the ERP answers for that
   * agent and that it holds none of `CRM_REFUSED_ERP_ROLES` (docs/ADR-0008). Reads only
   * `GET /v1/agent/self`: the candidate key is never used for a record request, so a key that
   * turns out to be wrong cannot have written anything.
   */
  async verifyNextAgent(tenantId: string): Promise<NextAgentCheck> {
    if (!isCandidateCredential(this.options.credential)) return { kind: "none" };
    const candidate = await this.options.credential.candidateAuthorization(tenantId);
    if (candidate === null) return { kind: "none" };
    if (candidate.key === null) {
      return {
        kind: "refused",
        agentId: candidate.agentId,
        detail: `no key for agent ${candidate.agentId} is loaded in ERP_AGENT_KEYS; add it beside the current key and restart the scheduler`,
      };
    }
    const named = parseAgentKey(candidate.key);
    if (named === null || named.tenantId !== tenantId.toLowerCase() || named.agentId !== candidate.agentId.toLowerCase()) {
      return {
        kind: "refused",
        agentId: candidate.agentId,
        detail: "the key loaded for the next agent does not name this tenant and that agent; it was not sent",
      };
    }
    let self: AgentSelf;
    try {
      const body = await this.send(tenantId, "GET", "/v1/agent/self", { "x-api-key": candidate.key });
      const parsed = parseAgentSelf(body);
      if (parsed === null) {
        return { kind: "unreachable", agentId: named.agentId, detail: "GET /v1/agent/self answered a body that is not an agent policy" };
      }
      self = parsed;
    } catch (err) {
      if (err instanceof ErpError && err.status === 401) {
        return {
          kind: "refused",
          agentId: named.agentId,
          detail: `the ERP did not accept the next agent's key (${err.code}); it may be suspended, revoked or rotated since it was loaded`,
        };
      }
      return {
        kind: "unreachable",
        agentId: named.agentId,
        detail: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
      };
    }
    const refused = checkAgentIdentity(tenantId, named, self);
    if (refused !== null) return { kind: "refused", agentId: named.agentId, detail: refused.message.slice(0, 450) };
    return { kind: "verified", agentId: named.agentId, self };
  }

  /** Forgets confirmed agent identities, so the next call re-asks the ERP. */
  forgetAgentIdentity(tenantId?: string): void {
    if (tenantId === undefined) {
      this.agents.clear();
      return;
    }
    const prefix = `${tenantId.toLowerCase()}:`;
    for (const k of [...this.agents.keys()]) if (k.startsWith(prefix)) this.agents.delete(k);
  }

  /** Builds and validates the query string. Throws before sending on a bad filter. */
  private buildListQuery(schema: TenantSchema, entity: string, options: ListOptions): string {
    const params = new URLSearchParams();

    for (const f of options.filters ?? []) {
      const op = f.op ?? "eq";
      schema.assertFilterable(entity, f.field, op, f.value);
      const key = op === "eq" ? f.field : `${f.field}[${op}]`;
      params.append(key, Array.isArray(f.value) ? f.value.join(",") : String(f.value));
    }

    if (options.sort !== undefined) {
      schema.assertSortable(entity, options.sort.field);
      params.set("sort", options.sort.field);
      params.set("order", options.sort.direction ?? "asc");
    }

    if (options.search !== undefined && options.search.trim() !== "") {
      params.set("q", options.search.trim());
    }
    if (options.fields !== undefined && options.fields.length > 0) {
      params.set("fields", options.fields.join(","));
    }
    if (options.limit !== undefined) {
      // Clamped here rather than sent and silently clamped by the server, so the
      // caller's page arithmetic matches what it actually gets back.
      params.set("limit", String(Math.min(Math.max(1, options.limit), MAX_PAGE_SIZE)));
    }
    if (options.cursor != null && options.cursor !== "") params.set("cursor", options.cursor);

    const qs = params.toString();
    return qs === "" ? "" : `?${qs}`;
  }

  /**
   * Confirms, at most once per `agentIdentityTtlMs`, that the agent this key names is the
   * agent the ERP answers for, and that it holds none of `CRM_REFUSED_ERP_ROLES`. Refuses
   * every call for the tenant otherwise (docs/ADR-0002).
   *
   * A 401 on the self read is re-thrown as an identity refusal naming the likely causes —
   * from the far side of a socket, a suspended, revoked or rotated agent all look like an
   * unexplained 401, and the next person reading the log needs the list.
   */
  private async assertAgentIdentity(tenantId: string, key: string): Promise<void> {
    const named = parseAgentKey(key);
    if (named === null) {
      throw new CredentialRoutingError(`the agent key configured for tenant ${tenantId} is not a well-formed cea_ token`);
    }
    const cacheKey = `${tenantId.toLowerCase()}:${named.agentId}`;
    const hit = this.agents.get(cacheKey);
    if (hit !== undefined && this.now() - hit.at < this.agentIdentityTtlMs) return;

    let pending = this.agentInflight.get(cacheKey);
    if (pending === undefined) {
      pending = (async (): Promise<AgentSelf> => {
        try {
          return await this.agentSelf(tenantId);
        } catch (err) {
          if (err instanceof ErpError && err.status === 401) {
            throw new AgentIdentityRefusedError(
              tenantId,
              `the ERP did not accept the agent key (${err.code}${err.detail !== undefined ? `: ${err.detail}` : ""}). ` +
                `The agent may be suspended or revoked, its token rotated, or the ERP not running ` +
                `--agent-admin-role. Check /v1/admin/agents/${named.agentId} in the ERP.`,
              "key_not_accepted",
            );
          }
          throw err;
        } finally {
          this.agentInflight.delete(cacheKey);
        }
      })();
      this.agentInflight.set(cacheKey, pending);
    }
    const self = await pending;
    const refused = checkAgentIdentity(tenantId, named, self);
    if (refused !== null) {
      this.agents.delete(cacheKey);
      throw refused;
    }
    this.agents.set(cacheKey, { self, at: this.now() });
    this.options.onAgentIdentity?.({
      tenantId,
      agentId: self.agentId,
      name: self.name,
      roles: self.roles,
      automaticWrites: self.automaticWrites,
    });
  }

  /**
   * The credential headers for one request. The ONLY place either credential header is set.
   *
   * An agent key is sent as `x-api-key` and never as a bearer token: the ERP's agent lookup
   * answers only on that header, and a `cea_` value in `Authorization` would be read as a
   * malformed JWT. A key whose embedded tenant is not the tenant this request is for is
   * refused HERE, before a socket is opened — the ERP would refuse it too (`tenant_mismatch`),
   * but a CRM that relied on that would have already sent one tenant's credential on another
   * tenant's request.
   */
  private async credentialHeaders(
    tenantId: string,
    skipAgentCheck: boolean,
  ): Promise<{ readonly headers: Record<string, string> }> {
    const auth = await authorizationOf(this.options.credential, tenantId);
    if (auth.scheme === "bearer") {
      if (auth.token.startsWith(AGENT_KEY_PREFIX)) {
        throw new CredentialRoutingError(
          `the credential for tenant ${tenantId} returned an agent key as a bearer token; it would not authenticate and was not sent`,
        );
      }
      return { headers: { authorization: `Bearer ${auth.token}` } };
    }
    const named = parseAgentKey(auth.key);
    if (named === null) {
      throw new CredentialRoutingError(`the agent key configured for tenant ${tenantId} is not a well-formed cea_ token; nothing was sent`);
    }
    if (named.tenantId !== tenantId.toLowerCase()) {
      throw new CredentialRoutingError(
        `the agent key offered for tenant ${tenantId} belongs to tenant ${named.tenantId}; it was not sent`,
      );
    }
    if (!skipAgentCheck) await this.assertAgentIdentity(tenantId, auth.key);
    return { headers: { "x-api-key": auth.key } };
  }

  /**
   * One request with credential headers this client chose itself — the candidate key in
   * `verifyNextAgent`. Kept to a GET with no body and no idempotency, which is all that caller
   * needs, so it cannot grow into a second write path.
   */
  private async send(
    tenantId: string,
    method: "GET",
    path: string,
    credentialHeaders: Readonly<Record<string, string>>,
  ): Promise<unknown> {
    const res = await withTimeout(
      this.options.fetch(`${this.baseUrl}${path}`, {
        method,
        headers: { ...credentialHeaders, "x-tenant-id": tenantId, accept: "application/json, application/problem+json" },
      }),
      this.timeoutMs,
      `${method} ${path}`,
    );
    const text = await res.text();
    const parsed = text === "" ? null : safeJson(text);
    if (res.status >= 400) throw toErpError(res.status, parsed ?? text);
    return parsed;
  }

  private async request(
    tenantId: string,
    method: string,
    path: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string,
    opts: { readonly skipAgentCheck?: boolean } = {},
  ): Promise<unknown> {
    const { headers: credentialHeaders } = await this.credentialHeaders(tenantId, opts.skipAgentCheck === true);
    const headers: Record<string, string> = {
      ...credentialHeaders,
      // Load-bearing: a JWT principal's tenant comes from this header, and the
      // gateway cross-checks it against the token's claim (ADR-0098). For an agent key
      // it is the same cross-check against the tenant the key was issued in.
      "x-tenant-id": tenantId,
      accept: "application/json, application/problem+json",
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (idempotencyKey !== undefined) headers["idempotency-key"] = idempotencyKey;

    const send = (key: string | undefined): ReturnType<FetchLike> => {
      const h = key === undefined ? headers : { ...headers, "idempotency-key": key };
      return withTimeout(
        this.options.fetch(`${this.baseUrl}${path}`, {
          method,
          headers: h,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        this.timeoutMs,
        `${method} ${path}`,
      );
    };

    let res = await send(idempotencyKey);

    // A REPLAYED REFUSAL IS NOT AN ANSWER, so ask again under a key the gateway has not
    // seen.
    //
    // The deployed gateway's idempotency store keeps a reply's STATUS and not its body
    // (`api-gateway-runtime/src/runtime.ts`: `bodyBytes: null`, `x-idempotent-replay:
    // "true"`), and it keeps a handler's 4xx and 5xx the same way it keeps a success, for a
    // 24-hour TTL in a store that never evicts. So a retry of the same outbox row — and the
    // relay retries on every transient refusal, 60 times over for a locked fiscal period —
    // got the status with the cause stripped out, which every error parse then failed. Two
    // measured consequences, both wrong in the expensive direction: a bodiless 422 read as
    // `validation_failed` and DEAD-LETTERED a correct write with
    // `rejected: unrecognised_error_shape`, and a bodiless 409 read as a bare `conflict` —
    // past the `invalid_transition` branch written to catch exactly it — and marked a
    // transition DELIVERED that the ERP had refused and never applied.
    //
    // Re-asking is safe by construction, and that is the whole argument: the gateway only
    // replays what it stored, and a stored 4xx/5xx means the handler REFUSED, so nothing was
    // written and nothing is applied twice. A replayed 2xx is left alone — there the write
    // did land, the empty body is expected, and the caller settles on it (which is what the
    // live gate's replay check pins).
    //
    // One extra request, never a loop: the second key is fresh, so the gateway cannot
    // replay it, and whatever comes back is a real answer from the handler.
    if (res.status >= 400 && res.headers.get("x-idempotent-replay") === "true") {
      this.options.onIdempotentReplay?.({ method, path, status: res.status });
      res = await send(`${idempotencyKey ?? "crm"}-asked-again-${randomUUID()}`);
    }

    const text = await res.text();
    const parsed = text === "" ? null : safeJson(text);

    if (res.status === 204) return null;
    if (res.status >= 400) throw toErpError(res.status, parsed ?? text);
    return parsed;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // An HTML error page from a proxy, or a truncated body. Hand the raw text to
    // the error mapper, which types it rather than throwing a SyntaxError from
    // somewhere unhelpful.
    return text;
  }
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ErpError("unavailable", 504, "client_timeout", `${label} exceeded ${ms}ms`, null)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Reads the ERP's list envelope, `{ data: [...], page: { limit, nextCursor } }`.
 *
 * Strict about the shape: a body that does not match means the route returned
 * something other than a list (an error the status did not flag, a proxy page),
 * and treating that as "zero records" would look like an empty tenant. For a
 * snapshot refresh that silently empties a table, so it throws instead.
 */
export function parseListPage<T>(body: unknown): ListPage<T> {
  if (body === null || typeof body !== "object" || !Array.isArray((body as { data?: unknown }).data)) {
    throw new ErpError(
      "unknown",
      200,
      "malformed_list_response",
      `expected { data: [...] }, got ${JSON.stringify(body)?.slice(0, 200)}`,
      body,
    );
  }
  const envelope = body as { data: T[]; page?: { nextCursor?: unknown } };
  const next = envelope.page?.nextCursor;
  return {
    data: envelope.data,
    nextCursor: typeof next === "string" && next !== "" ? next : null,
  };
}
