#!/usr/bin/env node
import { Pool } from "pg";
import { BillingService, billingConfigFromEnv, formatBillingBootLine } from "@crm/billing";
import { corsPolicyFromEnv } from "../cors.js";
import { signInDepsFromEnv } from "../handlers/signin.js";
import { JwksCache } from "../jwt.js";
import { startApi, type AuthConfig } from "../server.js";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`missing required environment variable ${name}`);
  return v;
}

async function main(): Promise<void> {
  const pool = new Pool({
    host: env("PGHOST", "/var/run/postgresql"),
    database: env("PGDATABASE"),
    user: env("PGUSER"),
    ...(process.env["PGPASSWORD"] !== undefined ? { password: process.env["PGPASSWORD"] } : {}),
    ...(process.env["PGPORT"] !== undefined ? { port: Number(process.env["PGPORT"]) } : {}),
    max: Number(process.env["PG_POOL_MAX"] ?? "10"),
  });

  // Read before anything listens: a mistyped origin is refused at startup, not discovered as an
  // app that cannot reach the API.
  const cors = corsPolicyFromEnv(process.env);

  // The CRM's own sign-in (docs/ADR-0007), when CRM_SESSION_KEY is set. A weak or placeholder
  // secret refuses the boot here rather than serving sessions anybody could forge.
  const signIn = signInDepsFromEnv(pool, process.env);

  // 0120 (docs/ADR-0010): the CRM bills its own module when CRM_BILLING=on. Read before anything
  // listens, so a configuration that cannot work (no webhook secret, a key that is not a Stripe
  // key) refuses the boot rather than serving companies it cannot judge.
  const billingConfig = billingConfigFromEnv(process.env);
  const billing = billingConfig.enabled ? new BillingService({ pool, config: billingConfig }) : undefined;

  // The external IdP stays optional ONLY when the CRM signs reps in itself: with neither, no
  // request could ever authenticate, which is a deployment that looks up and serves nothing.
  const oidcIssuer = process.env["OIDC_ISSUER"];
  let auth: AuthConfig | undefined;
  if (oidcIssuer !== undefined && oidcIssuer !== "") {
    auth = {
      issuer: oidcIssuer,
      audience: env("OIDC_AUDIENCE"),
      jwks: new JwksCache(env("OIDC_JWKS_URL"), async (url) => {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
        return res.json();
      }),
    };
  } else if (signIn === null) {
    throw new Error("set CRM_SESSION_KEY (the CRM's own sign-in) or OIDC_ISSUER (an external identity provider): with neither, nobody can sign in");
  }

  const api = await startApi({
    pool,
    cors,
    port: Number(process.env["PORT"] ?? "8080"),
    ...(auth !== undefined ? { auth } : {}),
    ...(signIn !== null ? { signIn } : {}),
    ...(billing !== undefined ? { billing } : {}),
    onBillingLog: (level, line) => console.log(JSON.stringify({ ts: new Date().toISOString(), type: "billing", level, detail: line })),
    // One JSON object per line, matching the scheduler. The ERP has no
    // structured logger (report R11), so this is ours to provide.
    onError: (err, ctx) =>
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: "error",
          correlationId: ctx.correlationId,
          path: ctx.path,
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        }),
      ),
  });

  console.log(
    JSON.stringify({ ts: new Date().toISOString(), type: "listening", port: api.port, corsOrigins: [...cors.origins] }),
  );
  // Said either way, so an operator can tell "not configured" from "configured and off".
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      type: "sign_in",
      builtIn: signIn !== null,
      issuer: signIn?.issuer ?? null,
      passkeys: signIn?.service.config.relyingParty?.id ?? null,
      companySso: signIn?.sso !== null && signIn !== null,
      resetEmail: signIn?.passwordResetEmail ?? false,
      externalIdp: auth?.issuer ?? null,
    }),
  );

  // Said either way: "billing off" and "billing on with no Stripe key" are both choices to see.
  const billingBoot = formatBillingBootLine(billingConfig);
  console.log(JSON.stringify({ ts: new Date().toISOString(), type: "billing", level: billingBoot.level, detail: billingBoot.line }));

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ ts: new Date().toISOString(), type: "shutdown", signal }));
    // Stops accepting, lets in-flight requests finish, then drains the pool.
    void api
      .close()
      .then(() => pool.end())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err: unknown) => {
  console.error(`api failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
