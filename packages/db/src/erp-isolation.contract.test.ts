import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * The isolation rule, as a test (docs/ADR-0002).
 *
 * THE RULE. A rep never reaches the ERP. Reps authenticate to the CRM's API with the CRM's own
 * identity provider; the CRM reaches the ERP as ONE ERP agent per company, from ONE process (the
 * scheduler), and the credential it presents there is the agent key and nothing a rep holds.
 * Three properties carry that, and each is checked here by reading the repository rather than by
 * trusting a convention somebody has to remember:
 *
 *   1. Only the scheduler binary (and the offline codegen tool) constructs an `ErpClient`. The
 *      API — the process a rep's token arrives at — constructs none, holds no ERP credential, and
 *      reads no ERP credential variable. So no code path exists by which a rep's bearer token
 *      could be forwarded: the process that holds it has no client to forward it with.
 *   2. Exactly one module sets an ERP credential header: `packages/acl/src/client.ts`. Its
 *      credential comes from the configured `TenantCredential`, never from a call argument.
 *   3. The compose file gives ERP credentials to the scheduler and to nothing else, and no
 *      script or compose file defaults the CRM's ERP identity to `erp_admin`.
 *
 * The other half of the rule — that the ERP itself refuses a rep's token — is a property of the
 * ERP and is measured by `scripts/verify-live-erp.sh`, not here.
 *
 * NO DATABASE: it reads files, which is why it lives beside `shell-heredoc.contract.test.ts`.
 */
describe("the CRM's ERP isolation rule", () => {
  const root = join(__dirname, "..", "..", "..");
  const packages = join(root, "packages");

  /** Every non-test TypeScript source file under `packages/<name>/src`, never `dist`. */
  const sources = (): { file: string; text: string }[] => {
    const out: { file: string; text: string }[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          walk(path);
          continue;
        }
        if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name.endsWith(".d.ts")) continue;
        out.push({ file: relative(root, path), text: readFileSync(path, "utf8") });
      }
    };
    for (const pkg of readdirSync(packages)) {
      const src = join(packages, pkg, "src");
      try {
        if (statSync(src).isDirectory()) walk(src);
      } catch {
        // A package with no src/ contributes nothing.
      }
    }
    return out;
  };

  /** Strips `//` and `/* *\/` comments, so a sentence ABOUT a header is not a use of one. */
  const code = (text: string): string =>
    text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

  const all = sources();

  it("read the sources, or every assertion below is vacuous", () => {
    // The guard on the guard: a wrong path would make each check pass by examining nothing.
    const files = all.map((s) => s.file);
    expect(all.length).toBeGreaterThan(100);
    expect(files).toContain("packages/acl/src/client.ts");
    expect(files).toContain("packages/scheduler/src/bin/scheduler.ts");
    expect(files.some((f) => f.startsWith("packages/api/src/"))).toBe(true);
  });

  it("constructs an ErpClient only in the scheduler binary and the offline codegen tool", () => {
    const sites = all.filter((s) => /new\s+ErpClient\s*\(/.test(code(s.text))).map((s) => s.file);
    expect(sites.sort()).toEqual(
      ["packages/acl/src/bin/codegen.ts", "packages/scheduler/src/bin/scheduler.ts"].sort(),
    );
  });

  it("gives the API no ERP client, no ERP credential and no ERP credential variable", () => {
    const api = all.filter((s) => s.file.startsWith("packages/api/src/"));
    const forbidden = [
      /\bErpClient\b/,
      /\bbuildServiceCredential\b/,
      /\bTenantErpCredential\b/,
      /\bServiceCredential\b/,
      /\bparseAgentKeys\b/,
      /ERP_AGENT_KEYS/,
      /\bERP_TOKEN\b/,
      /CRM_SIGNING_KEY/,
      /x-api-key/i,
    ];
    const hits = api.flatMap((s) => {
      const body = code(s.text);
      return forbidden.filter((re) => re.test(body)).map((re) => `${s.file}: ${String(re)}`);
    });
    expect(hits, "the process a rep's token arrives at must hold no way to reach the ERP").toEqual([]);
  });

  it("sets an ERP credential header in exactly one module", () => {
    const apiKey = all.filter((s) => /["'`]x-api-key["'`]/i.test(code(s.text))).map((s) => s.file);
    expect(apiKey).toEqual(["packages/acl/src/client.ts"]);
    const bearer = all.filter((s) => /`Bearer \$\{/.test(code(s.text))).map((s) => s.file);
    // ONE OTHER BEARER, AND IT IS NOT AN ERP CREDENTIAL. 0090's push sender presents a short-
    // lived Google OAuth access token to FCM, minted from the deployment's own service-account
    // key, and the token can authorise nothing but sending a push. It is listed by name rather
    // than the pattern being loosened, and pinned below to Google's host, so a second bearer
    // aimed anywhere else still fails here.
    //
    // AND A THIRD, also not an ERP credential (0120, docs/ADR-0010): billing presents the
    // deployment's Stripe key to Stripe. Pinned to Stripe's host the same way, and to the two
    // variables the key may come from, so a bearer aimed at the ERP from this module still fails.
    expect(bearer.sort()).toEqual(["packages/acl/src/client.ts", "packages/billing/src/stripe.ts", "packages/device/src/fcm.ts"]);
    const fcm = all.find((s) => s.file === "packages/device/src/fcm.ts");
    expect(fcm?.text, "the push sender's bearer must go to Google and nowhere else").toContain(
      "https://fcm.googleapis.com",
    );
    expect(code(fcm?.text ?? "")).not.toMatch(/\bErpClient\b|ERP_AGENT_KEYS|\bERP_TOKEN\b/);
    const stripe = all.find((s) => s.file === "packages/billing/src/stripe.ts");
    expect(stripe?.text, "the billing bearer must default to Stripe and nowhere else").toContain('"https://api.stripe.com"');
    expect(code(stripe?.text ?? "")).not.toMatch(/\bErpClient\b|ERP_AGENT_KEYS|\bERP_TOKEN\b|ERP_BASE_URL/);
    const billingConfig = all.find((s) => s.file === "packages/billing/src/config.ts");
    expect(code(billingConfig?.text ?? "")).not.toMatch(/ERP_AGENT_KEYS|\bERP_TOKEN\b|ERP_BASE_URL/);
  });

  /** The compose service blocks, by name, as text: enough for `environment:` keys. */
  const composeService = (yaml: string, service: string): string => {
    const lines = yaml.split("\n");
    const start = lines.findIndex((l) => l === `  ${service}:`);
    if (start < 0) return "";
    const end = lines.findIndex((l, i) => i > start && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(l));
    return lines.slice(start, end < 0 ? undefined : end).join("\n");
  };

  it("gives ERP credentials to the scheduler service and to no other compose service", () => {
    const yaml = readFileSync(join(root, "deploy", "docker-compose.yml"), "utf8");
    const scheduler = composeService(yaml, "scheduler");
    const api = composeService(yaml, "api");
    expect(scheduler, "the scheduler block was not found, so this check is vacuous").toContain(
      "ERP_AGENT_KEYS:",
    );
    expect(api, "the api block was not found, so this check is vacuous").toContain("environment:");
    for (const name of ["ERP_AGENT_KEYS", "ERP_TOKEN", "CRM_SIGNING_KEY", "ERP_BASE_URL"]) {
      expect(api.includes(name), `the api service must not be given ${name}`).toBe(false);
    }
  });

  it("defaults the CRM's ERP identity to erp_admin nowhere in scripts/ or deploy/", () => {
    const files = [
      ...readdirSync(join(root, "scripts")).map((f) => join(root, "scripts", f)),
      ...readdirSync(join(root, "scripts", "live-erp")).map((f) => join(root, "scripts", "live-erp", f)),
      ...readdirSync(join(root, "deploy")).map((f) => join(root, "deploy", f)),
    ].filter((f) => statSync(f).isFile() && /\.(sh|mjs|yml|yaml|env|example)$/.test(f));
    expect(files.length).toBeGreaterThan(5);
    const hits = files.filter((f) => /:-\s*erp_admin\b|:-\s*platform_admin\b/.test(readFileSync(f, "utf8")));
    expect(hits.map((f) => relative(root, f))).toEqual([]);
  });
});
