import { describe, expect, it } from "vitest";

import { CredentialConfigError, resolveCredentialConfig, type EnvLike } from "./boot.js";
import { generateServiceKeyPair } from "./signer.js";
import { DEFAULT_TTL_SECONDS, MAX_TTL_SECONDS, MIN_TTL_SECONDS } from "./token.js";

const PEM = generateServiceKeyPair().privateKeyPem;

const signingEnv = (extra: EnvLike = {}): EnvLike => ({
  CRM_SIGNING_KEY_PEM: PEM,
  CRM_TOKEN_ISSUER: "https://crm.example.com/",
  ERP_TOKEN_AUDIENCE: "crossengin-erp",
  ...extra,
});

describe("resolveCredentialConfig", () => {
  it("chooses the signing credential when a key is configured", () => {
    const config = resolveCredentialConfig(signingEnv());
    expect(config.kind).toBe("per_tenant");
    if (config.kind !== "per_tenant" || config.signing === null) throw new Error("unreachable");
    expect(config.signing.issuer).toBe("https://crm.example.com/");
    expect(config.signing.audience).toBe("crossengin-erp");
    expect(config.signing.ttlSeconds).toBe(DEFAULT_TTL_SECONDS);
    expect(config.agentKeys.size).toBe(0);
  });

  /**
   * An environment that still carries a leftover ERP_TOKEN must not keep using it
   * once a real key is available. Precedence, not a merge, and not an error: the
   * migration path is "add the key, then delete the token", and the middle state
   * has to do the right thing.
   */
  it("prefers the signing key over a leftover static token", () => {
    expect(resolveCredentialConfig(signingEnv({ ERP_TOKEN: "stale" })).kind).toBe("per_tenant");
  });

  it("reads the key from a file when asked", () => {
    const config = resolveCredentialConfig(
      { ...signingEnv(), CRM_SIGNING_KEY_PEM: undefined, CRM_SIGNING_KEY_FILE: "/secrets/key.pem" },
      (path) => (path === "/secrets/key.pem" ? PEM : (() => { throw new Error("ENOENT"); })()),
    );
    expect(config.kind === "per_tenant" && config.signing !== null).toBe(true);
  });

  it("reports an unreadable key file by path instead of falling back", () => {
    expect(() =>
      resolveCredentialConfig({ ...signingEnv(), CRM_SIGNING_KEY_PEM: undefined, CRM_SIGNING_KEY_FILE: "/nope" }, () => {
        throw new Error("ENOENT: no such file");
      }),
    ).toThrow(/CRM_SIGNING_KEY_FILE \/nope could not be read/);
  });

  it("refuses both key sources at once rather than picking one", () => {
    // Which one is live decides which key signs, and the only symptom of choosing
    // wrong is a 401.
    expect(() => resolveCredentialConfig(signingEnv({ CRM_SIGNING_KEY_FILE: "/secrets/key.pem" }))).toThrow(
      /both set/,
    );
  });

  it("requires the issuer and audience, naming the ERP flag each must match", () => {
    expect(() => resolveCredentialConfig(signingEnv({ CRM_TOKEN_ISSUER: undefined }))).toThrow(/--jwt-issuer/);
    expect(() => resolveCredentialConfig(signingEnv({ ERP_TOKEN_AUDIENCE: "" }))).toThrow(/--jwt-audience/);
  });

  it("holds a configured TTL inside the band the minter accepts", () => {
    expect(resolveCredentialConfig(signingEnv({ ERP_TOKEN_TTL_SECONDS: "300" }))).toMatchObject({
      signing: { ttlSeconds: 300 },
    });
    for (const bad of [String(MIN_TTL_SECONDS - 1), String(MAX_TTL_SECONDS + 1), "abc", "600.5"]) {
      expect(() => resolveCredentialConfig(signingEnv({ ERP_TOKEN_TTL_SECONDS: bad }))).toThrow(
        /ERP_TOKEN_TTL_SECONDS/,
      );
    }
  });

  describe("the static development token", () => {
    it("is accepted outside production", () => {
      expect(resolveCredentialConfig({ ERP_TOKEN: "dev-token" })).toEqual({ kind: "static", token: "dev-token" });
      expect(resolveCredentialConfig({ ERP_TOKEN: "dev-token", NODE_ENV: "development" }).kind).toBe("static");
    });

    /**
     * The refusal that was already in the scheduler and is now enforced here, where
     * it can be tested. A single static bearer token is shared across tenants,
     * carries whatever role the ERP bound it to, and cannot be rotated without a
     * restart — acceptable against a throwaway ERP, not against real tenants.
     */
    it("is refused in production, pointing at what to set instead", () => {
      expect(() => resolveCredentialConfig({ ERP_TOKEN: "dev-token", NODE_ENV: "production" })).toThrow(
        /ERP_AGENT_KEYS/,
      );
    });

    it("does not count an empty ERP_TOKEN as a credential", () => {
      expect(() => resolveCredentialConfig({ ERP_TOKEN: "" })).toThrow(/no ERP credential is configured/);
    });
  });

  describe("ERP agent keys (docs/ADR-0002)", () => {
    const T1 = "11111111-1111-4111-8111-111111111111";
    const T2 = "22222222-2222-4222-8222-222222222222";
    const A1 = "33333333-3333-4333-8333-333333333333";
    const A2 = "44444444-4444-4444-8444-444444444444";
    const key = (t: string, a: string, c = "S"): string => `cea_${t}_${a}_${c.repeat(43)}`;

    it("reads one key per tenant, separated by whitespace or commas, with no signing key needed", () => {
      const config = resolveCredentialConfig({ ERP_AGENT_KEYS: `${key(T1, A1)},\n  ${key(T2, A2)}` , NODE_ENV: "production" });
      expect(config.kind).toBe("per_tenant");
      if (config.kind !== "per_tenant") throw new Error("unreachable");
      expect(config.signing).toBeNull();
      expect([...config.agentKeys.keys()].sort()).toEqual([T1, T2]);
      expect(config.agentKeys.get(T1)).toEqual([expect.objectContaining({ tenantId: T1, agentId: A1 })]);
    });

    it("holds agent keys and a signing key at once — the tenant's row picks", () => {
      const config = resolveCredentialConfig(signingEnv({ ERP_AGENT_KEYS: key(T1, A1) }));
      expect(config.kind === "per_tenant" && config.signing !== null && config.agentKeys.size === 1).toBe(true);
    });

    it("prefers agent keys over a leftover static token", () => {
      expect(resolveCredentialConfig({ ERP_AGENT_KEYS: key(T1, A1), ERP_TOKEN: "stale" }).kind).toBe("per_tenant");
    });

    it("holds two keys for one tenant when they are two agents — the rotation overlap (docs/ADR-0004)", () => {
      const config = resolveCredentialConfig({ ERP_AGENT_KEYS: `${key(T1, A1, "X")} ${key(T1, A2, "Y")}` });
      expect(config.kind).toBe("per_tenant");
      if (config.kind !== "per_tenant") throw new Error("unreachable");
      expect(config.agentKeys.get(T1)?.map((e) => e.agentId)).toEqual([A1, A2]);
    });

    it("refuses two keys for one AGENT, naming it and neither secret", () => {
      let message = "";
      try {
        resolveCredentialConfig({ ERP_AGENT_KEYS: `${key(T1, A1, "X")} ${key(T1, A1, "Y")}` });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toMatch(/two keys for agent 3333/);
      expect(message).toContain(A1);
      expect(message).not.toContain("X".repeat(43));
      expect(message).not.toContain("Y".repeat(43));
    });

    it("refuses a third key for one tenant, naming all three agents and no secret", () => {
      const A3 = "55555555-5555-4555-8555-555555555555";
      let message = "";
      try {
        resolveCredentialConfig({ ERP_AGENT_KEYS: [key(T1, A1, "X"), key(T1, A2, "Y"), key(T1, A3, "Z")].join(" ") });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toMatch(/more than 2 keys for tenant 1111/);
      for (const a of [A1, A2, A3]) expect(message).toContain(a);
      for (const c of ["X", "Y", "Z"]) expect(message).not.toContain(c.repeat(43));
    });

    it("refuses a malformed entry by position, without quoting it", () => {
      expect(() => resolveCredentialConfig({ ERP_AGENT_KEYS: `${key(T1, A1)} cea_secret-ish-garbage` })).toThrow(
        /entry 2 is not an ERP agent key/,
      );
      expect(() => resolveCredentialConfig({ ERP_AGENT_KEYS: "cea_secret-ish-garbage" })).not.toThrow(
        /secret-ish-garbage/,
      );
    });

    it("reads the list from a file, and refuses the variable and the file together", () => {
      const config = resolveCredentialConfig({ ERP_AGENT_KEYS_FILE: "/run/secrets/k" }, (p) =>
        p === "/run/secrets/k" ? `${key(T1, A1)}\n` : "",
      );
      expect(config.kind).toBe("per_tenant");
      expect(() =>
        resolveCredentialConfig({ ERP_AGENT_KEYS: key(T1, A1), ERP_AGENT_KEYS_FILE: "/run/secrets/k" }),
      ).toThrow(/both set/);
    });

    it("refuses a set-but-empty list rather than starting with nothing", () => {
      expect(() => resolveCredentialConfig({ ERP_AGENT_KEYS_FILE: "/k" }, () => "\n  \n")).toThrow(/holds no key/);
    });
  });

  it("refuses to start with no credential at all", () => {
    // A process that starts credential-less just accumulates failures on the first
    // ERP call, which reads as an ERP outage rather than a missing variable.
    expect(() => resolveCredentialConfig({})).toThrow(CredentialConfigError);
    expect(() => resolveCredentialConfig({ NODE_ENV: "production" })).toThrow(/no ERP credential is configured/);
  });
});
