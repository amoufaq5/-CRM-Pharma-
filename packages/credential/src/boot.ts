import { readFileSync } from "node:fs";
import type { Pool } from "pg";

import type {
  AgentKeyIdentity,
  AuthorizingTenantCredential,
  BearerTenantCredential,
  CandidateTenantCredential,
} from "@crm/acl";

import { parseAgentKeys, TenantErpCredential, type AgentKeyRing } from "./agent-key.js";
import { reloadAgentKeys, type AgentKeyReloadOutcome } from "./agent-key-reload.js";
import { ServiceCredential, type MintEvent } from "./credential.js";
import { PostgresServiceKeyRegistry } from "./key-registry.js";
import { PostgresServiceRoleSource } from "./role-source.js";
import { LocalEd25519Signer } from "./signer.js";
import { DEFAULT_TTL_SECONDS, MAX_TTL_SECONDS, MIN_TTL_SECONDS } from "./token.js";

export type EnvLike = Readonly<Record<string, string | undefined>>;

export class CredentialConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialConfigError";
  }
}

export interface SigningConfig {
  readonly privateKeyPem: string;
  readonly issuer: string;
  readonly audience: string;
  readonly ttlSeconds: number;
}

export type CredentialConfig =
  /**
   * The deployed shape: each tenant's row in `crm.erp_service_principal` decides its credential
   * (0077). `agentKeys` serves the `agent_key` tenants — the default, and the only credential a
   * shipped ERP (`--credential-login`) accepts from the CRM; `signing` serves `service_token`
   * tenants, for an ERP that trusts the CRM's JWKS. Either may be empty, not both.
   */
  | {
      readonly kind: "per_tenant";
      readonly agentKeys: AgentKeyRing;
      readonly signing: SigningConfig | null;
    }
  | { readonly kind: "static"; readonly token: string };

/**
 * Decides which credential the environment is asking for, and refuses the
 * combinations that would be a security problem.
 *
 * Separated from the wiring so the rules can be tested without a database. The
 * rules themselves:
 *
 *   - Agent keys (`ERP_AGENT_KEYS` / `ERP_AGENT_KEYS_FILE`) and a signing key may both be
 *     present: the tenant's row picks. Both mean a real, per-tenant credential, and either
 *     takes precedence over ERP_TOKEN, so an environment that still carries a leftover static
 *     token does not silently keep using it.
 *   - ERP_TOKEN alone works only outside production. A single static bearer token
 *     shared across tenants, carrying whatever role the ERP bound it to, is the
 *     weakest credential in the system; it is fine against a throwaway ERP and
 *     not fine against real tenants.
 *   - No credential at all is a refusal here. A process that started without one would just
 *     accumulate failures on the first ERP call, which is harder to read than a
 *     refusal here.
 */
export function resolveCredentialConfig(env: EnvLike, readFile = defaultReadFile): CredentialConfig {
  const production = (env["NODE_ENV"] ?? "development") === "production";
  const keysRaw = agentKeysRaw(env, readFile);
  let agentKeys: AgentKeyRing = new Map();
  if (keysRaw !== null) {
    try {
      agentKeys = parseAgentKeys(keysRaw);
    } catch (err) {
      throw new CredentialConfigError(err instanceof Error ? err.message : String(err));
    }
    if (agentKeys.size === 0) {
      throw new CredentialConfigError(
        "ERP_AGENT_KEYS (or the file ERP_AGENT_KEYS_FILE names) is set but holds no key; unset it or add one",
      );
    }
  }

  const pem = signingKeyPem(env, readFile);
  const signing: SigningConfig | null =
    pem === null
      ? null
      : {
          privateKeyPem: pem,
          issuer: required(env, "CRM_TOKEN_ISSUER"),
          audience: required(env, "ERP_TOKEN_AUDIENCE"),
          ttlSeconds: ttl(env),
        };

  if (agentKeys.size > 0 || signing !== null) return { kind: "per_tenant", agentKeys, signing };

  const staticToken = env["ERP_TOKEN"];
  if (staticToken !== undefined && staticToken !== "") {
    if (production) {
      throw new CredentialConfigError(
        "ERP_TOKEN is a development-only static credential and must not be used in production. " +
          "Set ERP_AGENT_KEYS (an ERP agent key per tenant, docs/ADR-0002), or CRM_SIGNING_KEY_PEM " +
          "(or CRM_SIGNING_KEY_FILE) for an ERP that trusts the CRM's JWKS.",
      );
    }
    return { kind: "static", token: staticToken };
  }

  throw new CredentialConfigError(
    "no ERP credential is configured. Set ERP_AGENT_KEYS or ERP_AGENT_KEYS_FILE (an ERP agent key per " +
      "tenant — the credential a shipped ERP accepts, docs/ADR-0002); or CRM_SIGNING_KEY_PEM / " +
      "CRM_SIGNING_KEY_FILE (with CRM_TOKEN_ISSUER and ERP_TOKEN_AUDIENCE) for an ERP that trusts the " +
      "CRM's JWKS; or ERP_TOKEN outside production.",
  );
}

/** The agent-key list, from the variable or the file it names; refuses both at once. */
function agentKeysRaw(env: EnvLike, readFile: (path: string) => string): string | null {
  const inline = env["ERP_AGENT_KEYS"];
  const path = env["ERP_AGENT_KEYS_FILE"];
  if (inline !== undefined && inline !== "" && path !== undefined && path !== "") {
    throw new CredentialConfigError(
      "ERP_AGENT_KEYS and ERP_AGENT_KEYS_FILE are both set; remove one. " +
        "Guessing which is intended would decide which ERP agent acts for a tenant.",
    );
  }
  if (inline !== undefined && inline !== "") return inline;
  if (path !== undefined && path !== "") {
    try {
      return readFile(path);
    } catch (err) {
      // The message names the path and the reason, never the content.
      throw new CredentialConfigError(
        `ERP_AGENT_KEYS_FILE ${path} could not be read: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return null;
}

function signingKeyPem(env: EnvLike, readFile: (path: string) => string): string | null {
  const inline = env["CRM_SIGNING_KEY_PEM"];
  const path = env["CRM_SIGNING_KEY_FILE"];
  if (inline !== undefined && inline !== "" && path !== undefined && path !== "") {
    // Refusing rather than picking is the point: which one is live decides which
    // key signs, and getting it wrong produces 401s with no other symptom.
    throw new CredentialConfigError(
      "CRM_SIGNING_KEY_PEM and CRM_SIGNING_KEY_FILE are both set; remove one. " +
        "Guessing which is intended would decide which key signs.",
    );
  }
  if (inline !== undefined && inline !== "") return inline;
  if (path !== undefined && path !== "") {
    try {
      return readFile(path);
    } catch (err) {
      throw new CredentialConfigError(
        `CRM_SIGNING_KEY_FILE ${path} could not be read: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return null;
}

function defaultReadFile(path: string): string {
  return readFileSync(path, "utf8");
}

function required(env: EnvLike, name: string): string {
  const v = env[name];
  if (v === undefined || v === "") {
    throw new CredentialConfigError(
      `${name} is required when a signing key is configured. It must match the ERP's ` +
        `${name === "CRM_TOKEN_ISSUER" ? "--jwt-issuer" : "--jwt-audience"} exactly, ` +
        `or the ERP rejects every token.`,
    );
  }
  return v;
}

function ttl(env: EnvLike): number {
  const raw = env["ERP_TOKEN_TTL_SECONDS"];
  if (raw === undefined || raw === "") return DEFAULT_TTL_SECONDS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_TTL_SECONDS || n > MAX_TTL_SECONDS) {
    throw new CredentialConfigError(
      `ERP_TOKEN_TTL_SECONDS must be an integer in [${MIN_TTL_SECONDS}, ${MAX_TTL_SECONDS}]; got ${raw}`,
    );
  }
  return n;
}

export interface BuiltCredential {
  /**
   * Satisfies `TenantCredential`; hand it straight to `ErpClient`. It answers `authorization()`
   * per tenant, and `token()` for the tenants that use a bearer token.
   */
  readonly credential: AuthorizingTenantCredential &
    BearerTenantCredential &
    CandidateTenantCredential & {
      /** Drops cached principals, so a switched agent (0092) is used on the next call. */
      invalidate(tenantId?: string): void;
    };
  readonly kind: "per_tenant" | "static";
  /** The signing key's kid, or null when this process holds none. */
  readonly kid: string | null;
  /** The tenants this process holds an agent key for, by id only — never the key. */
  readonly agentKeys: readonly AgentKeyIdentity[];
  /** A condition worth logging that is not worth refusing to start over. */
  readonly warning: string | null;
  /**
   * The file the agent keys were read from, which `reloadAgentKeys` reads again; null when they
   * came from `ERP_AGENT_KEYS` (a running process cannot re-read its own environment) or there
   * are none (docs/ADR-0016).
   */
  readonly agentKeysFile: string | null;
  /** Re-reads `agentKeysFile` and swaps the keys in if that is safe; see `agent-key-reload.ts`. */
  reloadAgentKeys(): Promise<AgentKeyReloadOutcome>;
}

export interface BuildCredentialOptions {
  readonly pool: Pool;
  readonly env?: EnvLike;
  readonly onMint?: (event: MintEvent) => void;
  readonly readFile?: (path: string) => string;
}

/**
 * Builds the ERP credential a process should use, and verifies at BOOT that the
 * signing key it holds, if any, is one the ERP will accept.
 *
 * That check is the reason this is async and takes a pool. A signer whose key is
 * not in `crm.service_key` — because it was never published, or was retired —
 * mints tokens every verifier rejects with `credential_not_found`. From the far
 * side of an HTTP call that is indistinguishable from the ERP being misconfigured,
 * so it is worth catching here, where the cause is still legible.
 *
 * An agent key is NOT checked here: what proves one is the ERP answering
 * `GET /v1/agent/self` for it, which `ErpClient` asks before the first call per tenant and
 * refuses on (an admin role, a different agent, a 401) — see `@crm/acl`'s agent module.
 */
export async function buildServiceCredential(opts: BuildCredentialOptions): Promise<BuiltCredential> {
  const env = opts.env ?? process.env;
  const config = resolveCredentialConfig(env, opts.readFile ?? defaultReadFile);

  if (config.kind === "static") {
    const token = config.token;
    return {
      credential: {
        token: (): Promise<string> => Promise.resolve(token),
        authorization: () => Promise.resolve({ scheme: "bearer" as const, token }),
        // A static token has no agent and so nothing to rotate to.
        candidateAuthorization: () => Promise.resolve(null),
        invalidate: () => undefined,
      },
      kind: "static",
      kid: null,
      agentKeys: [],
      agentKeysFile: null,
      reloadAgentKeys: () => Promise.resolve({ kind: "refused" as const, reason: "a static ERP_TOKEN credential has no agent keys" }),
      warning:
        "using the static ERP_TOKEN credential. Development only — it is shared across tenants, " +
        "carries whatever role the ERP bound it to, and cannot be rotated without a restart.",
    };
  }

  const principals = new PostgresServiceRoleSource({ pool: opts.pool });
  let service: ServiceCredential | null = null;
  let kid: string | null = null;
  let warning: string | null = null;
  if (config.signing !== null) {
    const signer = LocalEd25519Signer.fromPkcs8Pem(config.signing.privateKeyPem);
    const check = await new PostgresServiceKeyRegistry({ pool: opts.pool }).checkSignerKey(signer.kid);
    service = new ServiceCredential({
      signer,
      roles: principals,
      issuer: config.signing.issuer,
      audience: config.signing.audience,
      ttlSeconds: config.signing.ttlSeconds,
      ...(opts.onMint !== undefined ? { onMint: opts.onMint } : {}),
    });
    kid = signer.kid;
    warning = check.warning;
  }

  const credential = new TenantErpCredential({ principals, agentKeys: config.agentKeys, service });
  const filePath = env["ERP_AGENT_KEYS_FILE"];
  const agentKeysFile = filePath !== undefined && filePath !== "" ? filePath : null;
  const readFile = opts.readFile ?? defaultReadFile;
  return {
    credential,
    kind: "per_tenant",
    kid,
    agentKeys: credential.agentKeyIdentities(),
    warning,
    agentKeysFile,
    reloadAgentKeys: () =>
      agentKeysFile === null
        ? Promise.resolve({
            kind: "refused" as const,
            reason: "the agent keys come from ERP_AGENT_KEYS, which a running process cannot re-read; use ERP_AGENT_KEYS_FILE to rotate without a restart",
          })
        : reloadAgentKeys({ target: credential, principals, read: () => readFile(agentKeysFile), path: agentKeysFile }),
  };
}
