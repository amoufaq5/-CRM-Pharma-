import { describe, expect, it, vi } from "vitest";
import { ErpClient, parseListPage, type FetchLike, type TenantCredential } from "./client.js";
import { ErpError } from "./problems.js";
import { UnknownEntityError, UnsupportedFilterError } from "./ui-schema.js";
import { ERP_SCHEMA_FIXTURE, ERP_SCHEMA_FULL } from "./fixtures.js";

const TENANT = "11111111-1111-4111-8111-111111111111";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** Records every request and replies from a queue of canned responses. */
function harness(
  responses: Array<{ status: number; body: unknown }> = [],
  schema: unknown = ERP_SCHEMA_FIXTURE,
): { client: ErpClient; calls: Call[]; enqueue: (status: number, body: unknown) => void } {
  const calls: Call[] = [];
  const queue = [...responses];
  const fetchImpl: FetchLike = (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) });
    if (url.endsWith("/v1/meta/schema")) {
      return Promise.resolve(response(200, schema));
    }
    const next = queue.shift() ?? { status: 200, body: { data: [], page: { nextCursor: null } } };
    return Promise.resolve(response(next.status, next.body));
  };
  const credential: TenantCredential = { token: () => Promise.resolve("ed25519-token") };
  return {
    client: new ErpClient({ baseUrl: "https://erp.example/", credential, fetch: fetchImpl }),
    calls,
    enqueue: (status, body) => queue.push({ status, body }),
  };
}

function response(status: number, body: unknown) {
  return {
    status,
    headers: { get: () => null },
    text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function queryOf(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

describe("auth and transport", () => {
  it("sends the bearer token and the load-bearing x-tenant-id header", async () => {
    const { client, calls } = harness();
    await client.list(TENANT, "Item");
    const req = calls.at(-1)!;
    expect(req.headers["authorization"]).toBe("Bearer ed25519-token");
    // The gateway derives a JWT principal's tenant from this header and
    // cross-checks it against the token claim. Omitting it is a 401.
    expect(req.headers["x-tenant-id"]).toBe(TENANT);
  });

  it("accepts both the gateway's and the handler's content types", async () => {
    const { client, calls } = harness();
    await client.list(TENANT, "Item");
    expect(calls.at(-1)!.headers["accept"]).toContain("application/problem+json");
  });

  it("normalises an HTML proxy page into a typed error rather than a SyntaxError", async () => {
    const { client, enqueue } = harness();
    enqueue(502, "<html>Bad Gateway</html>");
    await expect(client.list(TENANT, "Item")).rejects.toMatchObject({
      name: "ErpError",
      kind: "unavailable",
      code: "unrecognised_error_shape",
    });
  });

  it("maps the handler's bare {error} shape as readily as RFC 9457", async () => {
    const { client, enqueue } = harness();
    enqueue(403, { error: "forbidden", detail: "role may not list" });
    await expect(client.list(TENANT, "Item")).rejects.toMatchObject({ kind: "forbidden" });
  });
});

describe("schema-derived slugs", () => {
  it("requests the slug the server publishes, never its deprecated alias", async () => {
    // The ERP served `/v1/opportunitys` until its ADR-0546 and serves `/v1/opportunities` now, the
    // old spelling only as a deprecated alias. The client reads the slug from the served schema,
    // so it followed without a code change; this pins that it never sends the alias.
    const { client, calls } = harness();
    await client.list(TENANT, "Opportunity");
    expect(calls.at(-1)!.url).toContain("/v1/opportunities");
    expect(calls.at(-1)!.url).not.toContain("/v1/opportunitys");
  });

  it("never requests a legacy slug, for any operation on any entity that has one (docs/ADR-0024)", async () => {
    // Every entity in the captured schema whose old spelling is still served as an alias, driven
    // through every request shape the client builds. A URL naming an alias is a request that works
    // today and stops working the day the ERP retires the alias.
    const withAlias = ERP_SCHEMA_FULL.entities.filter((e) => e.legacySlug !== undefined);
    expect(withAlias.map((e) => e.name).sort()).toEqual(
      ["Activity", "BillOfMaterials", "Currency", "JournalEntry", "Opportunity"],
    );
    const legacy = new Set(withAlias.map((e) => e.legacySlug!));
    const { client, calls, enqueue } = harness([], ERP_SCHEMA_FULL);
    for (const e of withAlias) {
      await client.list(TENANT, e.name);
      enqueue(200, { id: "r1" });
      await client.get(TENANT, e.name, "r1");
      enqueue(201, { id: "r1" });
      await client.create(TENANT, e.name, { id: "r1" });
      enqueue(200, { id: "r1" });
      await client.update(TENANT, e.name, "r1", { name: "x" });
      const t = e.transitions[0];
      if (t !== undefined) {
        enqueue(200, { id: "r1" });
        await client.transition(TENANT, e.name, "r1", t.name);
      }
    }
    const segments = calls.map((c) => new URL(c.url).pathname.split("/")[2]);
    expect(segments.filter((s) => s !== undefined && legacy.has(s))).toEqual([]);
    // And the canonical spellings were all requested, so the assertion above is not vacuous.
    for (const e of withAlias) expect(segments).toContain(e.slug);
  });

  it("fetches the schema once and reuses it within the TTL", async () => {
    const { client, calls } = harness();
    await client.list(TENANT, "Item");
    await client.list(TENANT, "Item");
    await client.list(TENANT, "Opportunity");
    expect(calls.filter((c) => c.url.endsWith("/v1/meta/schema"))).toHaveLength(1);
  });

  it("de-duplicates concurrent schema fetches", async () => {
    const { client, calls } = harness();
    await Promise.all([
      client.list(TENANT, "Item"),
      client.list(TENANT, "Item"),
      client.list(TENANT, "Opportunity"),
    ]);
    expect(calls.filter((c) => c.url.endsWith("/v1/meta/schema"))).toHaveLength(1);
  });

  it("caches per tenant, because per-tenant manifests serve different entity sets", async () => {
    const { client, calls } = harness();
    const other = "22222222-2222-4222-8222-222222222222";
    await client.list(TENANT, "Item");
    await client.list(other, "Item");
    expect(calls.filter((c) => c.url.endsWith("/v1/meta/schema"))).toHaveLength(2);
  });

  it("refuses an entity this tenant is not served", async () => {
    const { client } = harness();
    await expect(client.list(TENANT, "PerishableLot")).rejects.toThrow(UnknownEntityError);
  });
});

describe("filter validation — refusing what the ERP would mishandle", () => {
  it("refuses a non-filterable field instead of sending it", async () => {
    // The ERP silently DROPS an unknown filter param, so the query comes back
    // wider than asked for. Sending and hoping is the bug.
    const { client, calls } = harness();
    const before = calls.length;
    // `description` is a real `Item` field and is NOT in its filterableFields. It used to
    // be `name` here, which the hand-written fixture wrongly made unfilterable — the real
    // schema does allow filtering on `name`, so that assertion was testing nothing.
    await expect(
      client.list(TENANT, "Item", { filters: [{ field: "description", value: "x" }] }),
    ).rejects.toThrow(UnsupportedFilterError);
    // Only the schema fetch happened; the list request was never made.
    expect(calls.filter((c) => c.url.includes("/v1/items"))).toHaveLength(0);
    expect(calls.length).toBeGreaterThan(before - 1);
  });

  it("sends a range filter on a numeric field — the ERP compares numbers as numbers (docs/ADR-0024)", async () => {
    // Refused until ADR-0024, because the deployed store compared `document ->> 'list_price'` as
    // text (report R19). Since the ERP's ADR-0333 it filters through a guarded numeric cast; the
    // live gate measures `?list_price[gte]=1000` returning exactly the rows at or above 1000.
    const { client, calls } = harness();
    await client.list(TENANT, "Item", { filters: [{ field: "list_price", op: "gte", value: "1000" }] });
    expect(queryOf(calls.at(-1)!.url).get("list_price[gte]")).toBe("1000");
  });

  it("allows EQUALITY on a numeric field", async () => {
    const { client, calls } = harness();
    await client.list(TENANT, "Item", { filters: [{ field: "list_price", op: "eq", value: "10" }] });
    expect(queryOf(calls.at(-1)!.url).get("list_price")).toBe("10");
  });

  it.each([
    ["n/a", "ne"],
    ["n/a", "gt"],
    ["1e3", "gte"],
    [" 7", "eq"],
    ["0x10", "lt"],
    ["Infinity", "lte"],
  ])("refuses %j as a value for %s on a numeric field, before sending", async (value, op) => {
    // The ERP does not refuse a value its numeric cast cannot read: it replaces the predicate
    // with a constant, so `ne` with a word matches EVERY row. Refused here, with no request made.
    const { client, calls } = harness();
    await client.schema(TENANT);
    const before = calls.length;
    await expect(
      client.list(TENANT, "Item", { filters: [{ field: "list_price", op, value }] }),
    ).rejects.toThrow(/not a plain decimal number/);
    expect(calls.length).toBe(before);
  });

  it("checks every member of an `in` list on a numeric field", async () => {
    const { client, calls } = harness();
    await client.list(TENANT, "Item", { filters: [{ field: "list_price", op: "in", value: ["10", "20.50", "-3"] }] });
    expect(queryOf(calls.at(-1)!.url).get("list_price[in]")).toBe("10,20.50,-3");
    await expect(
      client.list(TENANT, "Item", { filters: [{ field: "list_price", op: "in", value: ["10", "ten"] }] }),
    ).rejects.toThrow(/"ten" is not a plain decimal number/);
  });

  it("allows a range filter on a DATE — ISO-8601 sorts chronologically as text", async () => {
    // The accident that makes a date range sound on the deployed store, where every
    // comparison is textual. `Expense.incurred_on` is the subject because it is one of
    // the nine filterable date fields the ERP actually serves; this test used
    // `Item.updated_at`, which the ERP serves on no entity at all — so for the life of
    // the project it proved the exemption against a field that does not exist.
    const { client, calls } = harness();
    await client.list(TENANT, "Expense", {
      filters: [{ field: "incurred_on", op: "gte", value: "2026-09-01" }],
    });
    expect(queryOf(calls.at(-1)!.url).get("incurred_on[gte]")).toBe("2026-09-01");
  });

  it("sends a sort on a numeric field — the ERP orders numbers as numbers (docs/ADR-0024)", async () => {
    const { client, calls } = harness();
    await client.list(TENANT, "Item", { sort: { field: "list_price", direction: "desc" } });
    expect(queryOf(calls.at(-1)!.url).get("sort")).toBe("list_price");
    expect(queryOf(calls.at(-1)!.url).get("order")).toBe("desc");
  });

  it("refuses sorting by a non-sortable field", async () => {
    const { client } = harness();
    await expect(
      client.list(TENANT, "Opportunity", { sort: { field: "account_id" } }),
    ).rejects.toThrow(UnsupportedFilterError);
  });
});

describe("query building", () => {
  it("renders operators, in-lists, search, projection and limit", async () => {
    const { client, calls } = harness();
    // Sorted by `incurred_on` on `Expense` rather than `updated_at` on `Opportunity`:
    // `Opportunity.sortableFields` is EMPTY in the real schema (true of 34 of the ERP's
    // 54 entities), so there is nothing legal to sort it by, and `updated_at` is served
    // on nothing.
    await client.list(TENANT, "Expense", {
      filters: [{ field: "state", op: "in", value: ["approved", "reimbursed"] }],
      sort: { field: "incurred_on", direction: "desc" },
      search: "  acme  ",
      fields: ["id", "category"],
      limit: 25,
    });
    const q = queryOf(calls.at(-1)!.url);
    expect(q.get("state[in]")).toBe("approved,reimbursed");
    expect(q.get("sort")).toBe("incurred_on");
    expect(q.get("order")).toBe("desc");
    expect(q.get("q")).toBe("acme");
    expect(q.get("fields")).toBe("id,category");
    expect(q.get("limit")).toBe("25");
  });

  it("clamps limit to the ERP's ceiling rather than letting the server do it silently", async () => {
    const { client, calls } = harness();
    await client.list(TENANT, "Item", { limit: 5000 });
    expect(queryOf(calls.at(-1)!.url).get("limit")).toBe("500");
  });
});

describe("pagination", () => {
  it("follows the keyset cursor across pages", async () => {
    const { client, enqueue, calls } = harness();
    enqueue(200, { data: [{ id: "a" }, { id: "b" }], page: { nextCursor: "cur1" } });
    enqueue(200, { data: [{ id: "c" }], page: { nextCursor: null } });

    const seen: string[] = [];
    for await (const rec of client.listAll<{ id: string }>(TENANT, "Item")) seen.push(rec.id);

    expect(seen).toEqual(["a", "b", "c"]);
    expect(queryOf(calls.at(-1)!.url).get("cursor")).toBe("cur1");
  });

  it("treats an empty-string cursor as the end, not as a cursor", async () => {
    expect(parseListPage({ data: [], page: { nextCursor: "" } }).nextCursor).toBeNull();
  });

  it("throws on a malformed list body rather than reporting zero records", async () => {
    // A snapshot refresh that reads "zero records" from a broken response would
    // silently empty the table. Loud beats empty.
    const { client, enqueue } = harness();
    enqueue(200, { unexpected: true });
    await expect(client.list(TENANT, "Item")).rejects.toThrow(/malformed_list_response/);
  });
});

describe("writes", () => {
  it("sends a client-minted id and an Idempotency-Key on create", async () => {
    const { client, enqueue, calls } = harness();
    enqueue(201, { id: "crm_abc", sku: "X" });
    await client.create(TENANT, "Item", { id: "crm_abc", sku: "X" }, "key-1");
    const req = calls.at(-1)!;
    expect(req.method).toBe("POST");
    expect(req.headers["idempotency-key"]).toBe("key-1");
    // Dedup rests on the ERP's (tenant_id, entity, record_id) unique constraint,
    // a durable guarantee, not on the header's in-memory store.
    expect(JSON.parse(req.body!)).toMatchObject({ id: "crm_abc" });
  });

  it("returns null rather than throwing when a get 404s", async () => {
    const { client, enqueue } = harness();
    enqueue(404, { error: "not_found" });
    expect(await client.get(TENANT, "Item", "missing")).toBeNull();
  });

  it("posts a lifecycle transition at the server's slug", async () => {
    const { client, enqueue, calls } = harness();
    enqueue(200, { id: "o1", stage: "won" });
    await client.transition(TENANT, "Opportunity", "o1", "win");
    expect(calls.at(-1)!.url).toContain("/v1/opportunities/o1/win");
  });

  it("refuses an unknown transition locally instead of sending a doomed request", async () => {
    // A bad transition name is a 404 from the gateway, indistinguishable from a
    // missing record — which would send the relay into a retry loop for
    // something that can never succeed.
    const { client, calls } = harness();
    await expect(client.transition(TENANT, "Opportunity", "o1", "reopen")).rejects.toThrow(
      /has no transition "reopen".*win, lose/s,
    );
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("url-encodes an id so a path-traversing id cannot reshape the route", async () => {
    const { client, enqueue, calls } = harness();
    enqueue(200, { id: "x" });
    await client.get(TENANT, "Item", "a/../../admin");
    expect(calls.at(-1)!.url).toContain("a%2F..%2F..%2Fadmin");
  });
});

describe("timeouts", () => {
  it("fails a hung request as a retryable error", async () => {
    vi.useFakeTimers();
    try {
      const credential: TenantCredential = { token: () => Promise.resolve("t") };
      const fetchImpl: FetchLike = (url) =>
        url.endsWith("/v1/meta/schema")
          ? Promise.resolve(response(200, ERP_SCHEMA_FIXTURE))
          : new Promise(() => {});
      const client = new ErpClient({
        baseUrl: "https://erp.example",
        credential,
        fetch: fetchImpl,
        timeoutMs: 50,
      });
      const pending = client.list(TENANT, "Item");
      const assertion = expect(pending).rejects.toMatchObject({
        kind: "unavailable",
        code: "client_timeout",
      });
      await vi.advanceTimersByTimeAsync(60);
      await assertion;
      // Retryable, so the relay backs off rather than dead-lettering.
      await pending.catch((e: ErpError) => expect(e.retryable).toBe(true));
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * THE GATEWAY'S REPLAY, which keeps a reply's status and not its body.
 *
 * `api-gateway-runtime` serves a `replay_hit_match` as `{status, bodyBytes: null,
 * "x-idempotent-replay": "true"}`, and it stores a handler's 4xx and 5xx the same way it
 * stores a success — for a 24-hour TTL, in a store that never evicts. So the relay, which
 * re-sends the same outbox row under the same key on every transient refusal (sixty times
 * over for a locked fiscal period), was handed the status with the cause stripped out.
 *
 * Both measured consequences were wrong in the expensive direction: a bodiless 422 parsed
 * as `validation_failed` and dead-lettered a correct write, and a bodiless 409 parsed as a
 * bare `conflict` — past the `invalid_transition` branch written to catch exactly it — and
 * marked a transition delivered that the ERP had refused and never applied.
 */
describe("a replayed refusal is asked again", () => {
  const replay = (status: number) => ({
    status,
    headers: { get: (n: string) => (n === "x-idempotent-replay" ? "true" : null) },
    text: () => Promise.resolve(""),
  });

  function replayHarness(second: { status: number; body: unknown }): {
    client: ErpClient;
    calls: Call[];
    replays: Array<{ method: string; path: string; status: number }>;
  } {
    const calls: Call[] = [];
    const replays: Array<{ method: string; path: string; status: number }> = [];
    let writes = 0;
    const fetchImpl: FetchLike = (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers });
      if (url.endsWith("/v1/meta/schema")) return Promise.resolve(response(200, ERP_SCHEMA_FIXTURE));
      writes += 1;
      // First write replays; the second — under a key the gateway has never seen — is the
      // handler answering for real.
      return Promise.resolve(writes === 1 ? replay(second.status) : response(second.status, second.body));
    };
    const credential: TenantCredential = { token: () => Promise.resolve("ed25519-token") };
    return {
      client: new ErpClient({
        baseUrl: "https://erp.example/",
        credential,
        fetch: fetchImpl,
        onIdempotentReplay: (i) => replays.push(i),
      }),
      calls,
      replays,
    };
  }

  const writeKeys = (calls: Call[]): string[] =>
    calls.filter((c) => c.method !== "GET").map((c) => c.headers["idempotency-key"] ?? "");

  it("recovers the ERP's own sentence from a replayed 422, instead of dead-lettering a correct write", async () => {
    const h = replayHarness({ status: 422, body: { error: "period_locked", detail: "2026-10 is closed" } });
    const err = await h.client
      .create(TENANT, "Expense", { id: "crm-exp-1" }, "crm-exp-1-r0")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ErpError);
    // The cause survives — which is the whole point, because `period_locked` is what tells
    // the relay to wait rather than to give up.
    expect((err as ErpError).code).toBe("period_locked");
    expect((err as ErpError).detail).toContain("2026-10 is closed");

    // Exactly one extra request, and the second key is not the first.
    const keys = writeKeys(h.calls);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe("crm-exp-1-r0");
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[1]).toContain("asked-again");
    expect(h.replays).toEqual([{ method: "POST", path: "/v1/expenses", status: 422 }]);
  });

  it("recovers `invalid_transition` from a replayed 409, instead of calling it delivered", async () => {
    const h = replayHarness({
      status: 409,
      body: { error: "invalid_transition", detail: "'reimburse' cannot fire from 'approved'" },
    });
    const err = await h.client
      .transition(TENANT, "Expense", "crm-exp-2", "reimburse", {}, "crm-exp-2-r0")
      .catch((e: unknown) => e);
    expect((err as ErpError).code).toBe("invalid_transition");
    expect(writeKeys(h.calls)).toHaveLength(2);
  });

  /**
   * A replayed SUCCESS is left alone, and that is not an oversight: there the write really
   * did land, the empty body is expected, and the caller settles on it. Re-asking would be
   * a second write attempt against a record that already exists.
   */
  it("does not ask again for a replayed success", async () => {
    const calls: Call[] = [];
    let writes = 0;
    const fetchImpl: FetchLike = (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers });
      if (url.endsWith("/v1/meta/schema")) return Promise.resolve(response(200, ERP_SCHEMA_FIXTURE));
      writes += 1;
      return Promise.resolve(replay(201));
    };
    const credential: TenantCredential = { token: () => Promise.resolve("ed25519-token") };
    const client = new ErpClient({ baseUrl: "https://erp.example/", credential, fetch: fetchImpl });
    expect(await client.create(TENANT, "Expense", { id: "crm-exp-3" }, "k")).toBeNull();
    expect(writes).toBe(1);
  });

  it("asks again once and no more, so a replaying gateway cannot become a loop", async () => {
    // Every answer is a replay. The second key is fresh, so a gateway that replays it
    // anyway is misbehaving — and the client must still stop, not spin.
    const calls: Call[] = [];
    const fetchImpl: FetchLike = (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers });
      if (url.endsWith("/v1/meta/schema")) return Promise.resolve(response(200, ERP_SCHEMA_FIXTURE));
      return Promise.resolve(replay(422));
    };
    const credential: TenantCredential = { token: () => Promise.resolve("ed25519-token") };
    const client = new ErpClient({ baseUrl: "https://erp.example/", credential, fetch: fetchImpl });
    await client.create(TENANT, "Expense", { id: "crm-exp-4" }, "k").catch(() => undefined);
    expect(writeKeys(calls)).toHaveLength(2);
  });
});

describe("an ERP agent key (docs/ADR-0002)", () => {
  const AGENT = "22222222-2222-4222-8222-222222222222";
  const SECRET = "A".repeat(43);
  const KEY = `cea_${TENANT}_${AGENT}_${SECRET}`;

  function agentHarness(selfBody: unknown, selfStatus = 200, key = KEY) {
    const calls: Call[] = [];
    const events: unknown[] = [];
    let now = 0;
    const fetchImpl: FetchLike = (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) });
      if (url.endsWith("/v1/agent/self")) return Promise.resolve(response(selfStatus, selfBody));
      if (url.endsWith("/v1/meta/schema")) return Promise.resolve(response(200, ERP_SCHEMA_FIXTURE));
      return Promise.resolve(response(200, { data: [], page: { nextCursor: null } }));
    };
    const credential: TenantCredential = {
      authorization: () => Promise.resolve({ scheme: "agent_key" as const, key }),
    };
    const client = new ErpClient({
      baseUrl: "https://erp.example",
      credential,
      fetch: fetchImpl,
      now: () => now,
      onAgentIdentity: (e) => events.push(e),
    });
    return { client, calls, events, advance: (ms: number) => (now += ms) };
  }

  const NARROW = { agentId: AGENT, name: "crm", roles: ["erp_viewer", "warehouse_clerk"], automaticWrites: ["StockMovement.create"] };

  it("sends the key as x-api-key, never as a bearer token, beside the tenant header", async () => {
    const { client, calls } = agentHarness(NARROW);
    await client.list(TENANT, "Item");
    const req = calls.at(-1)!;
    expect(req.headers["x-api-key"]).toBe(KEY);
    expect(req.headers["authorization"]).toBeUndefined();
    expect(req.headers["x-tenant-id"]).toBe(TENANT);
  });

  it("confirms the agent once per window, and again after it", async () => {
    const { client, calls, advance } = agentHarness(NARROW);
    await client.list(TENANT, "Item");
    await client.list(TENANT, "Item");
    expect(calls.filter((c) => c.url.endsWith("/v1/agent/self"))).toHaveLength(1);
    advance(5 * 60 * 1000 + 1);
    await client.list(TENANT, "Item");
    expect(calls.filter((c) => c.url.endsWith("/v1/agent/self"))).toHaveLength(2);
  });

  it("reports the confirmed identity with ids and roles, and never the key", async () => {
    const { client, events } = agentHarness(NARROW);
    await client.list(TENANT, "Item");
    expect(events).toEqual([{ tenantId: TENANT, ...NARROW }]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it.each(["erp_admin", "platform_admin"])(
    "refuses an agent holding %s before reading or writing a single record",
    async (role) => {
      const { client, calls } = agentHarness({ ...NARROW, roles: ["erp_viewer", role] });
      await expect(client.list(TENANT, "Item")).rejects.toMatchObject({ name: "AgentIdentityRefusedError" });
      await expect(client.create(TENANT, "StockMovement", { id: "x" })).rejects.toMatchObject({
        name: "AgentIdentityRefusedError",
      });
      // Only the self reads went out: no schema, no list, no write.
      expect(calls.every((c) => c.url.endsWith("/v1/agent/self"))).toBe(true);
    },
  );

  it("refuses when the ERP answers for a different agent than the key names", async () => {
    const { client } = agentHarness({ ...NARROW, agentId: "33333333-3333-4333-8333-333333333333" });
    await expect(client.list(TENANT, "Item")).rejects.toThrow(/key names agent 2222/);
  });

  it("turns a 401 on the self read into a refusal that names the likely causes", async () => {
    const { client } = agentHarness({ type: "https://crossengin.io/errors/unauthorized", title: "x", status: 401 }, 401);
    await expect(client.list(TENANT, "Item")).rejects.toThrow(/suspended or revoked/);
  });

  it("refuses a malformed self body rather than confirming an identity it could not read", async () => {
    const { client } = agentHarness({ agentId: AGENT, roles: "erp_viewer" });
    await expect(client.list(TENANT, "Item")).rejects.toMatchObject({ code: "malformed_agent_self" });
  });

  it("never sends one tenant's key on another tenant's request", async () => {
    const other = "44444444-4444-4444-8444-444444444444";
    const { client, calls } = agentHarness(NARROW, 200, `cea_${other}_${AGENT}_${SECRET}`);
    await expect(client.list(TENANT, "Item")).rejects.toMatchObject({ name: "CredentialRoutingError" });
    expect(calls).toHaveLength(0);
  });

  it("refuses a malformed key without sending it", async () => {
    const { client, calls } = agentHarness(NARROW, 200, "cea_not-a-key");
    await expect(client.list(TENANT, "Item")).rejects.toMatchObject({ name: "CredentialRoutingError" });
    expect(calls).toHaveLength(0);
  });

  it("refuses a bearer credential that is really an agent key", async () => {
    const calls: Call[] = [];
    const client = new ErpClient({
      baseUrl: "https://erp.example",
      credential: { token: () => Promise.resolve(KEY) },
      fetch: (url, init) => {
        calls.push({ url, method: init.method, headers: init.headers });
        return Promise.resolve(response(200, {}));
      },
    });
    await expect(client.list(TENANT, "Item")).rejects.toMatchObject({ name: "CredentialRoutingError" });
    expect(calls).toHaveLength(0);
  });

  it("reads and files proposals, keeping only rows it can read", async () => {
    const proposal = {
      id: "55555555-5555-4555-8555-555555555555",
      operationId: "expense.reimburse",
      params: { id: "crm-exp-1" },
      body: {},
      rationale: "r",
      status: "pending",
      expiresAt: "2026-12-20T00:00:00.000Z",
      decidedAt: null,
      decisionNote: null,
      resultStatus: null,
      resultError: null,
      resultRecordId: null,
      createdAt: "2026-12-13T00:00:00.000Z",
    };
    const calls: Call[] = [];
    const client = new ErpClient({
      baseUrl: "https://erp.example",
      credential: { authorization: () => Promise.resolve({ scheme: "agent_key" as const, key: KEY }) },
      fetch: (url, init) => {
        calls.push({ url, method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) });
        if (url.endsWith("/v1/agent/self")) return Promise.resolve(response(200, NARROW));
        if (init.method === "POST") return Promise.resolve(response(201, { proposal, existing: false }));
        return Promise.resolve(response(200, { pending: [proposal, { id: 7 }], decided: [] }));
      },
    });
    const listed = await client.agentProposals(TENANT);
    expect(listed.pending.map((p) => p.id)).toEqual([proposal.id]);
    expect(listed.unreadable).toBe(1);
    const filed = await client.fileAgentProposal(TENANT, {
      operationId: "expense.reimburse",
      params: { id: "crm-exp-1" },
      body: {},
      rationale: "r",
    });
    expect(filed).toEqual({ proposal, existing: false });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("https://erp.example/v1/agent/proposals");
    expect(JSON.parse(post.body!)).toEqual({ operationId: "expense.reimburse", params: { id: "crm-exp-1" }, body: {}, rationale: "r" });
  });
});
