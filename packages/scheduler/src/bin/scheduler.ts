#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { ErpClient, type FetchLike } from "@crm/acl";
import { erpStockMovementReader } from "../stock-movements.js";
import { buildServiceCredential, watchAgentKeyFile } from "@crm/credential";
import { DEFAULT_PUSH_SECRET_ENV, PushDispatcher, PushSender, parseServiceAccount } from "@crm/device";
import {
  EndpointProbeRunner,
  NotificationDispatcher,
  SmtpProber,
  SmtpSender,
  WebhookProber,
  WebhookSender,
  checkChannelCoverage,
  loadDkimSigner,
  type ChannelProber,
  type ChannelSender,
  type FetchLike as NotifyFetch,
  type SmtpRelayConfig,
  type SmtpTransport,
} from "@crm/notify";
import { OutboxRelay, checkErpConnection, summariseErpConnection, type RelayEvent } from "@crm/relay";
import { SnapshotRefresher } from "@crm/sync";
import { BillingService, billingConfigFromEnv, formatBillingBootLine } from "@crm/billing";

import { Scheduler, type SchedulerEvent } from "../scheduler.js";
import { activeTenants } from "../store.js";

/**
 * The CRM's background process: drains the outbox to the ERP and keeps the
 * snapshot tables current.
 *
 * Long-running by necessity, exactly as `operate-server` is on the ERP side —
 * its schedulers are in-process too. Serverless can host the CRM's API but not
 * this.
 */

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`missing required environment variable ${name}`);
  return v;
}

/**
 * The push sender, when an FCM credential is configured (docs/ADR-0006).
 *
 * `FCM_SERVICE_ACCOUNT_JSON` (the key file's contents) or `FCM_SERVICE_ACCOUNT_FILE` (a path
 * to it, for a secret mounted as a file) is the switch; neither set means nothing is sent, and
 * the queue is still swept — pushes expire after a day and are pruned — so phones registered
 * against a server with no push configured do not grow a table for ever. The key is parsed HERE, at boot, so a
 * malformed one stops the process with a sentence naming the field — never the key — instead
 * of dead-lettering every push. `FCM_PROJECT_ID` overrides the key file's own project.
 *
 * The contents are held in a process-local map handed to the sender, not written back into
 * `process.env`: the sender reads its credential by NAME, like the webhook sender, and the
 * name it is given is the one the operator set.
 */
function buildPush(pool: Pool): PushDispatcher {
  const inline = process.env[DEFAULT_PUSH_SECRET_ENV];
  const file = process.env["FCM_SERVICE_ACCOUNT_FILE"];
  let raw: string | undefined = inline !== undefined && inline !== "" ? inline : undefined;
  if (raw === undefined && file !== undefined && file !== "") raw = readFileSync(file, "utf8");
  if (raw === undefined) {
    console.log(JSON.stringify({ ts: new Date().toISOString(), type: "push", note: "no FCM credential: pushes are queued, expired and pruned, never sent" }));
    return new PushDispatcher({ pool, secretEnv: DEFAULT_PUSH_SECRET_ENV, sender: null });
  }
  const projectId = process.env["FCM_PROJECT_ID"];
  const account = parseServiceAccount(raw, projectId !== undefined && projectId !== "" ? projectId : undefined);
  console.log(
    JSON.stringify({ ts: new Date().toISOString(), type: "push", project: account.projectId, client: account.clientEmail }),
  );
  return new PushDispatcher({
    pool,
    secretEnv: DEFAULT_PUSH_SECRET_ENV,
    sender: new PushSender({
      fetch: globalThis.fetch as unknown as NotifyFetch,
      env: { [DEFAULT_PUSH_SECRET_ENV]: raw },
      ...(projectId !== undefined && projectId !== "" ? { projectId } : {}),
    }),
  });
}

/**
 * How often the ERP connection is asked about (docs/ADR-0008). Optional, and the defaults are
 * the production cadence; a deployment shortens them only to see a change sooner, which is what
 * the live gate does. A value that is not a positive whole number of milliseconds refuses boot
 * rather than being read as "probe constantly".
 */
function erpProbeTimingFromEnv(): { openProbeMs?: number; heldProbeMs?: number; verifyEveryMs?: number } {
  const read = (name: string): number | undefined => {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1000) throw new Error(`${name} must be a whole number of milliseconds, at least 1000; got ${JSON.stringify(raw)}`);
    return n;
  };
  const openProbeMs = read("ERP_STANDING_OPEN_PROBE_MS");
  const heldProbeMs = read("ERP_STANDING_HELD_PROBE_MS");
  const verifyEveryMs = read("ERP_ROTATION_VERIFY_MS");
  return {
    ...(openProbeMs !== undefined ? { openProbeMs } : {}),
    ...(heldProbeMs !== undefined ? { heldProbeMs } : {}),
    ...(verifyEveryMs !== undefined ? { verifyEveryMs } : {}),
  };
}

const SMTP_TRANSPORTS: readonly SmtpTransport[] = ["starttls", "implicit_tls", "plaintext"];

/**
 * The email sender, when one is configured.
 *
 * `SMTP_HOST` is the switch: absent means this process sends webhooks only, and an `email`
 * endpoint row dead-letters with a readable reason. Present means the sender is built HERE,
 * at boot, so its constructor refusals — a From that is not a mailbox, a port that is not a
 * port, plaintext to anywhere but loopback — stop the process instead of being discovered
 * one dead notification at a time. That refusal was unreachable until this function
 * existed: nothing outside the tests had ever called the constructor.
 *
 * The password is NOT read here. It is read per delivery, from the variable each endpoint
 * row names in `secret_env`, so two tenants relaying through the same host with different
 * credentials need no second process.
 */
function buildMailRelay(): SmtpRelayConfig | null {
  const host = process.env["SMTP_HOST"];
  if (host === undefined || host === "") return null;

  const transport = process.env["SMTP_TRANSPORT"];
  if (transport !== undefined && !SMTP_TRANSPORTS.includes(transport as SmtpTransport)) {
    throw new Error(`SMTP_TRANSPORT must be one of ${SMTP_TRANSPORTS.join(", ")}, not ${JSON.stringify(transport)}`);
  }
  const port = Number(process.env["SMTP_PORT"] ?? (transport === "implicit_tls" ? "465" : "587"));
  const relay: SmtpRelayConfig = {
    host,
    port,
    from: env("SMTP_FROM"),
    ...(transport !== undefined ? { transport: transport as SmtpTransport } : {}),
    // Absent means no AUTH is attempted at all, which is the only sane reading of "no
    // username": attempting AUTH with an empty one would fail every send identically.
    ...(process.env["SMTP_USERNAME"] !== undefined ? { username: process.env["SMTP_USERNAME"] } : {}),
    ...(process.env["SMTP_CLIENT_NAME"] !== undefined ? { clientName: process.env["SMTP_CLIENT_NAME"] } : {}),
  };
  return relay;
}

const SMTP_TIMEOUT = (): { timeoutMs?: number } =>
  process.env["SMTP_TIMEOUT_MS"] !== undefined ? { timeoutMs: Number(process.env["SMTP_TIMEOUT_MS"]) } : {};

function log(event: SchedulerEvent): void {
  // One JSON object per line: greppable, and ready for a log shipper whenever
  // the CRM grows one. The ERP has no structured logger at all (report R11), so
  // this is ours to provide.
  const line = { ts: new Date().toISOString(), ...event };
  const stream =
    event.type === "job_error" || event.type === "tick_error" || event.type === "platform_job_error"
      ? console.error
      : console.log;
  stream(JSON.stringify(line));
}

/**
 * The relay's per-row events, filtered to the two an aggregate cannot replace.
 *
 * `OutboxRelay` was constructed with no `onEvent` at all, so every `RelayEvent` went
 * nowhere outside the tests and the per-tenant summary line was production's whole view of
 * the queue. That made `settle_lost` — added precisely so a refused settlement stops
 * reading as a settlement — invisible in the only place it matters.
 *
 * `delivered` and `retry` are deliberately NOT logged: a drain of two hundred rows would
 * emit two hundred lines to say what `claimed=/delivered=/retried=` already says, and a log
 * nobody can read is not observability. `dead` and `settle_lost` are the two where the ROW
 * is the information — which write will never land, and which settlement was discarded — and
 * no count can reconstruct either afterwards. Both go to stderr: one is a rep's write lost
 * permanently, the other is two workers racing.
 */
function logRelayEvent(event: RelayEvent): void {
  if (event.type !== "dead" && event.type !== "settle_lost") return;
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      type: `relay_${event.type}`,
      outboxId: event.row.id,
      tenantId: event.row.tenant_id,
      entity: event.row.entity,
      operation: event.row.operation,
      targetRecordId: event.row.target_record_id,
      reason: event.outcome.reason,
    }),
  );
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

  /**
   * The ERP credential (ADR-0001 item 10).
   *
   * Built before anything else starts, and it verifies at boot that the signing key
   * is published in the JWKS the API serves — a key that is absent or retired mints
   * tokens the ERP rejects with credential_not_found, which from here looks exactly
   * like the ERP being misconfigured.
   *
   * The mint event deliberately carries the kid, role and jti and NOT the token:
   * the token is a bearer credential and must not reach a log line.
   */
  const built = await buildServiceCredential({
    pool,
    onMint: (e) =>
      console.log(
        JSON.stringify({
          ts: new Date().toISOString(),
          type: "token_minted",
          tenantId: e.tenantId,
          kid: e.kid,
          role: e.role,
          secondaryRoles: e.secondaryRoles,
          jti: e.jti,
          expiresAt: new Date(e.expiresAtSeconds * 1000).toISOString(),
        }),
      ),
  });
  // The agent keys by tenant and agent id — never the key — so an operator can see which ERP
  // identity this process will present for each tenant (docs/ADR-0002).
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      type: "credential",
      kind: built.kind,
      kid: built.kid,
      agentKeys: built.agentKeys,
    }),
  );
  if (built.warning !== null) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), type: "warning", detail: built.warning }));
  }

  const client = new ErpClient({
    baseUrl: env("ERP_BASE_URL"),
    credential: built.credential,
    fetch: globalThis.fetch as unknown as FetchLike,
    // Each time the client confirms an ERP agent (`GET /v1/agent/self`) it says which agent,
    // which roles and which writes it may do alone. The roles are the isolation rule's evidence:
    // a refused one (`erp_admin`) never reaches this line, because the client refuses first.
    onAgentIdentity: (e) =>
      console.log(
        JSON.stringify({
          ts: new Date().toISOString(),
          type: "erp_agent",
          tenantId: e.tenantId,
          agentId: e.agentId,
          name: e.name,
          roles: e.roles,
          automaticWrites: e.automaticWrites,
        }),
      ),
  });

  // One relay config, two consumers. The sender and the prober must agree about the host,
  // the transport and the From, or a probe would report on a relay the sender never uses.
  const mailRelay = buildMailRelay();
  // DKIM for the From domain (docs/ADR-0008). Loaded at boot so a broken key stops the process
  // here rather than reaching the first notification; a half configuration is refused too.
  const dkim = mailRelay === null ? null : loadDkimSigner(process.env, mailRelay.from, (path) => readFileSync(path, "utf8"));
  if (dkim !== null) {
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), type: "dkim", domain: dkim.domain, selector: dkim.selector, algorithm: dkim.algorithm, dns: dkim.dnsName, dnsRecord: dkim.dnsRecord }),
    );
  }
  const signing = dkim === null ? {} : { dkim };
  const senders: readonly ChannelSender[] = [
    new WebhookSender({ fetch: globalThis.fetch as unknown as NotifyFetch }),
    ...(mailRelay === null
      ? []
      : [
          new SmtpSender({ relay: mailRelay, ...signing, ...SMTP_TIMEOUT() }),
          // 0065. TWO SENDERS, ONE CLASS, ONE RELAY — the conversation is identical and only
          // the question "where does this go" differs: the `email` channel takes its mailbox
          // from the endpoint's frozen url, `email_recipient` from the address resolved onto
          // each delivery. Registered unconditionally alongside the other, because the
          // alternative is a deployment that mails the ops mailbox and silently retries every
          // personally-addressed signal until it dead-letters. There is no second prober: an
          // `email_recipient` endpoint has no fixed mailbox to probe, and `SmtpProber` says so
          // on the `email` channel's behalf.
          new SmtpSender({ relay: mailRelay, channel: "email_recipient", ...signing, ...SMTP_TIMEOUT() }),
        ]),
  ];
  const probers: readonly ChannelProber[] = [
    new WebhookProber({ fetch: globalThis.fetch as unknown as NotifyFetch }),
    ...(mailRelay === null ? [] : [new SmtpProber({ relay: mailRelay, ...SMTP_TIMEOUT() })]),
  ];
  console.log(
    JSON.stringify({ ts: new Date().toISOString(), type: "senders", channels: senders.map((x) => x.channel) }),
  );

  /**
   * Does every endpoint in the database have a sender in THIS process? (0034)
   *
   * Said once, at boot, because that is when an operator is looking. It does NOT refuse to
   * start, and that is the decision: the TLS refusal in `SmtpSender`'s constructor is a
   * statement about this process's own configuration with no legitimate counter-example,
   * whereas coverage is a statement about tenant data that changes while the process runs
   * — an administrator can create an email endpoint a minute after a webhook-only
   * scheduler booted. And the blast radius is inverted: refusing to start takes down the
   * relay drain, the expiry sweep and expense posting for EVERY tenant because one tenant
   * configured one endpoint this binary cannot serve. A late notification is a late
   * notification; a scheduler that will not start means a rep's write never reaches the
   * ERP.
   *
   * Per tenant, necessarily: `crm.notification_endpoint` is RLS-forced and boot happens
   * before any tenant context exists, so a single cross-tenant SELECT returns zero rows
   * — correctly, and silently, which would report every deployment clean.
   */
  const coverageClient = await pool.connect();
  let tenantIds: readonly string[];
  try {
    tenantIds = (await activeTenants(coverageClient)).map((t) => t.tenant_id);
  } finally {
    coverageClient.release();
  }
  const coverage = await checkChannelCoverage(pool, tenantIds, senders);
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      type: "channel_coverage",
      verdict: coverage.verdict,
      registered: coverage.registered,
      tenants: coverage.tenantsChecked,
      unreadable: coverage.unreadable,
      summary: coverage.summary,
    }),
  );
  for (const line of coverage.lines) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), type: "warning", detail: line }));
  }

  const push = buildPush(pool);
  // 0120 (docs/ADR-0010): the CRM's billing of its own module, from the environment only. Said at
  // boot either way; a configuration that is on and cannot work refuses here, not at the first tick.
  // The scheduler never receives a Stripe webhook, so it does not need that endpoint's secret
  // (docs/ADR-0016); the API, which serves the route, still refuses to start without it.
  const billingConfig = billingConfigFromEnv(process.env, { verifiesWebhooks: false });
  const billingBoot = formatBillingBootLine(billingConfig);
  console.log(JSON.stringify({ ts: new Date().toISOString(), type: "billing", level: billingBoot.level, detail: billingBoot.line }));
  const billing = billingConfig.enabled ? new BillingService({ pool, config: billingConfig }) : undefined;
  const workerId = `${process.env["HOSTNAME"] ?? "local"}-${process.pid}`;
  const erpProbeTiming = erpProbeTimingFromEnv();
  const scheduler = new Scheduler({
    pool,
    // `onEvent` is what makes a `RelayEvent` exist in a deployed process at all. Without
    // it every per-row event the relay emits — `delivered`, `dead`, `retry`, `reclaimed`
    // and `settle_lost` — went nowhere outside the tests, so the per-tenant summary line
    // was the whole of production's view of the queue. `settle_lost` is the one that made
    // that a defect rather than a choice: it names a row whose settlement was discarded,
    // which no aggregate can reconstruct afterwards.
    relay: new OutboxRelay({ pool, client, workerId, onEvent: logRelayEvent }),
    // The tenant's standing in the ERP and any staged agent-key rotation (docs/ADR-0008), before
    // each drain. `invalidate` is what makes a switched agent the one presented on the next call
    // rather than after the principal cache's five minutes.
    erpConnection: async (tenantId: string) =>
      summariseErpConnection(
        await checkErpConnection({ pool, client, invalidate: (t) => built.credential.invalidate(t), ...erpProbeTiming }, tenantId),
      ),
    refresher: new SnapshotRefresher({ pool, client }),
    ...(billing !== undefined ? { billing } : {}),
    // ADR-0005: the issue poll reads the ERP's stock movements at each rep's location.
    stockMovements: erpStockMovementReader(client),
    // Both senders read each endpoint's secret from the environment by name, so nothing
    // secret is in the database and the process needs no configuration beyond the
    // variables those endpoints point at.
    notifications: new NotificationDispatcher({ pool, senders }),
    endpointProbes: new EndpointProbeRunner({ pool, probers, workerId }),
    push,
    // The same check the boot block above ran, asked again per tenant per dispatch tick.
    // One tenant at a time rather than the whole report: the Scheduler dedupes per tenant,
    // and a report over every tenant would make one tenant's change look like everyone's.
    // `unreadable` is folded into the lines because a tenant this process cannot ask about
    // is not a tenant it can promise anything for.
    channelCoverage: async (tenantId: string) => {
      const r = await checkChannelCoverage(pool, [tenantId], senders);
      return {
        verdict: r.verdict,
        lines: r.unreadable.length > 0 ? [...r.lines, `unreadable: ${r.unreadable.join(", ")}`] : r.lines,
      };
    },
    ...(process.env["TICK_INTERVAL_MS"] !== undefined
      ? { tickIntervalMs: Number(process.env["TICK_INTERVAL_MS"]) }
      : {}),
    onEvent: log,
  });

  /**
   * The agent key file, read again on change or SIGHUP (docs/ADR-0016), so a rotation's
   * "add the next key" and "remove the old one" no longer need a restart. A refused file keeps
   * the keys in use and says why; nothing here ever prints a key.
   */
  let reloading = Promise.resolve();
  const reloadAgentKeys = (cause: string): void => {
    reloading = reloading.then(async () => {
      const outcome = await built.reloadAgentKeys();
      const ts = new Date().toISOString();
      if (outcome.kind === "reloaded") {
        // What the client learned about each changed tenant's agent is asked again.
        for (const tenantId of outcome.changedTenants) client.forgetAgentIdentity(tenantId);
        console.log(JSON.stringify({ ts, type: "agent_keys_reloaded", cause, changedTenants: outcome.changedTenants, agentKeys: outcome.agentKeys }));
      } else if (outcome.kind === "refused") {
        console.error(JSON.stringify({ ts, type: "agent_keys_reload_refused", cause, reason: outcome.reason }));
      }
    });
  };
  const stopWatchingKeys = built.agentKeysFile !== null ? watchAgentKeyFile(built.agentKeysFile, () => reloadAgentKeys("file_changed")) : () => undefined;
  process.on("SIGHUP", () => reloadAgentKeys("SIGHUP"));

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return; // a second Ctrl-C must not race the first
    shuttingDown = true;
    stopWatchingKeys();
    console.log(JSON.stringify({ ts: new Date().toISOString(), type: "shutdown", signal }));
    // Waits for the tick in flight, so a deploy never kills a half-drained
    // outbox mid-dispatch.
    void scheduler
      .stop()
      .then(() => pool.end())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  console.log(JSON.stringify({ ts: new Date().toISOString(), type: "started", workerId }));
  scheduler.start();
}

main().catch((err: unknown) => {
  console.error(`scheduler failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
