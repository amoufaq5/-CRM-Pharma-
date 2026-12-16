import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "@crm/notify";

import {
  FCM_SCOPE,
  FcmClient,
  InvalidServiceAccountError,
  classifyFcmResponse,
  fcmRequestBody,
  parseServiceAccount,
  signAssertion,
} from "./fcm.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const KEY_FILE = JSON.stringify({
  type: "service_account",
  project_id: "crm-test-project",
  private_key_id: "kid-1",
  private_key: PEM,
  client_email: "push@crm-test-project.iam.gserviceaccount.com",
  token_uri: "https://oauth2.example.test/token",
});

interface Call {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** A fake Google: an OAuth token endpoint that verifies the assertion, and FCM. */
function fakeGoogle(
  fcm: (call: Call) => { status: number; body: unknown },
  opts: { tokenStatus?: number; expiresIn?: number } = {},
): { fetch: FetchLike; calls: Call[]; tokensIssued: () => number } {
  const calls: Call[] = [];
  let issued = 0;
  const fetch: FetchLike = async (url, init) => {
    const call = { url, headers: init.headers, body: init.body };
    calls.push(call);
    if (url === "https://oauth2.example.test/token") {
      const form = new URLSearchParams(init.body);
      const assertion = form.get("assertion") ?? "";
      const [h, c, s] = assertion.split(".");
      const ok = createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(s ?? "", "base64url"));
      if (!ok || opts.tokenStatus !== undefined) {
        return { status: opts.tokenStatus ?? 400, text: async () => JSON.stringify({ error: "invalid_grant", error_description: "Invalid JWT Signature." }) };
      }
      issued += 1;
      return { status: 200, text: async () => JSON.stringify({ access_token: `ya29.token-${issued}`, expires_in: opts.expiresIn ?? 3599 }) };
    }
    const answer = fcm(call);
    return { status: answer.status, text: async () => JSON.stringify(answer.body) };
  };
  return { fetch, calls, tokensIssued: () => issued };
}

const message = {
  token: "fcm-device-token-aaaaaaaaaaaaaaaaaaaaaaaa",
  title: "Samples are waiting for you to accept",
  body: "Open the CRM to read it.",
  data: { notificationId: "n-1", kind: "sample_transfer_awaiting_acceptance", route: "/push/n-1" },
  ttlSeconds: 86400,
};

describe("the FCM service account", () => {
  it("parses a Google key file", () => {
    const account = parseServiceAccount(KEY_FILE);
    expect(account).toMatchObject({ projectId: "crm-test-project", clientEmail: "push@crm-test-project.iam.gserviceaccount.com", privateKeyId: "kid-1" });
  });

  it("refuses a broken one without ever quoting the key in the message", () => {
    const bad = [
      "not json " + PEM,
      JSON.stringify({ type: "authorized_user", private_key: PEM }),
      JSON.stringify({ private_key: PEM, project_id: "p" }),
      JSON.stringify({ client_email: "a@b", project_id: "p", private_key: "nope" }),
      JSON.stringify({ client_email: "a@b", private_key: PEM }),
      JSON.stringify({ client_email: "a@b", project_id: "p", private_key: PEM, token_uri: "http://plain.example" }),
    ];
    for (const raw of bad) {
      let caught: unknown;
      try {
        parseServiceAccount(raw);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(InvalidServiceAccountError);
      expect((caught as Error).message).not.toContain("PRIVATE KEY");
      expect((caught as Error).message).not.toContain(PEM.slice(40, 80));
    }
  });

  it("signs an assertion Google can verify, for the messaging scope only", () => {
    const account = parseServiceAccount(KEY_FILE);
    const jwt = signAssertion(account, 1_700_000_000);
    const [h, c, s] = jwt.split(".");
    expect(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(s!, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT", kid: "kid-1" });
    expect(JSON.parse(Buffer.from(c!, "base64url").toString())).toEqual({
      iss: account.clientEmail,
      scope: FCM_SCOPE,
      aud: "https://oauth2.example.test/token",
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });
  });
});

describe("sending through FCM", () => {
  it("mints one access token and reuses it until a minute before it expires", async () => {
    let now = 1_000_000;
    const google = fakeGoogle(() => ({ status: 200, body: { name: "projects/crm-test-project/messages/1" } }));
    const client = new FcmClient({ account: parseServiceAccount(KEY_FILE), fetch: google.fetch, now: () => now });
    expect(await client.send(message)).toEqual({ kind: "delivered", status: 200 });
    expect(await client.send(message)).toEqual({ kind: "delivered", status: 200 });
    expect(google.tokensIssued()).toBe(1);
    now += 3_599_000 - 59_000; // inside the last minute
    await client.send(message);
    expect(google.tokensIssued()).toBe(2);
    const sends = google.calls.filter((c) => c.url.includes("messages:send"));
    expect(sends[0]!.url).toBe("https://fcm.googleapis.com/v1/projects/crm-test-project/messages:send");
    expect(sends[0]!.headers["authorization"]).toBe("Bearer ya29.token-1");
    expect(sends[2]!.headers["authorization"]).toBe("Bearer ya29.token-2");
  });

  it("shares one token request between concurrent sends", async () => {
    const google = fakeGoogle(() => ({ status: 200, body: {} }));
    const client = new FcmClient({ account: parseServiceAccount(KEY_FILE), fetch: google.fetch });
    await Promise.all([client.send(message), client.send(message), client.send(message)]);
    expect(google.tokensIssued()).toBe(1);
  });

  it("says a refused credential plainly, without the key, and does not retry a 4xx", async () => {
    const google = fakeGoogle(() => ({ status: 200, body: {} }), { tokenStatus: 400 });
    const client = new FcmClient({ account: parseServiceAccount(KEY_FILE), fetch: google.fetch });
    const result = await client.send(message);
    expect(result.kind).toBe("dead");
    expect(result.kind !== "delivered" && result.error).toContain("invalid_grant");
    expect(JSON.stringify(result)).not.toContain("PRIVATE KEY");
  });

  it("forgets the access token when FCM stops accepting it, so the retry mints a new one", async () => {
    let first = true;
    const google = fakeGoogle(() => {
      if (first) {
        first = false;
        return { status: 401, body: { error: { code: 401, status: "UNAUTHENTICATED", message: "Request had invalid authentication credentials." } } };
      }
      return { status: 200, body: {} };
    });
    const client = new FcmClient({ account: parseServiceAccount(KEY_FILE), fetch: google.fetch });
    expect((await client.send(message)).kind).toBe("retry");
    expect((await client.send(message)).kind).toBe("delivered");
    expect(google.tokensIssued()).toBe(2);
  });

  it("puts only the title, the body and the ids on the wire", () => {
    const body = fcmRequestBody(message) as { message: Record<string, unknown> };
    expect(Object.keys(body.message).sort()).toEqual(["android", "apns", "data", "notification", "token"]);
    expect(body.message["notification"]).toEqual({ title: message.title, body: message.body });
    expect(body.message["data"]).toEqual(message.data);
    expect(JSON.stringify(body)).toContain('"ttl":"86400s"');
  });
});

describe("what FCM's answer means", () => {
  const err = (status: number, code: string, errorCode?: string, msg = "x") => ({
    error: {
      code: status,
      status: code,
      message: msg,
      details: errorCode === undefined ? [] : [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode }],
    },
  });
  const classify = (status: number, body: unknown) => classifyFcmResponse(status, JSON.stringify(body));

  it("revokes the device when the app was uninstalled", () => {
    expect(classify(404, err(404, "NOT_FOUND", "UNREGISTERED"))).toMatchObject({ kind: "dead", deviceGone: "unregistered" });
  });
  it("revokes a token issued for another project, and a token FCM calls invalid", () => {
    expect(classify(403, err(403, "PERMISSION_DENIED", "SENDER_ID_MISMATCH"))).toMatchObject({ kind: "dead", deviceGone: "rejected" });
    expect(
      classify(400, err(400, "INVALID_ARGUMENT", "INVALID_ARGUMENT", "The registration token is not a valid FCM registration token")),
    ).toMatchObject({ kind: "dead", deviceGone: "rejected" });
  });
  it("does not blame the device for a bad message", () => {
    const r = classify(400, err(400, "INVALID_ARGUMENT", "INVALID_ARGUMENT", "Invalid value at 'message.data'"));
    expect(r).toMatchObject({ kind: "dead" });
    expect("deviceGone" in r).toBe(false);
  });
  it("retries quota, unavailability and server errors", () => {
    expect(classify(429, err(429, "RESOURCE_EXHAUSTED", "QUOTA_EXCEEDED")).kind).toBe("retry");
    expect(classify(503, err(503, "UNAVAILABLE", "UNAVAILABLE")).kind).toBe("retry");
    expect(classifyFcmResponse(502, "<html>bad gateway</html>").kind).toBe("retry");
  });
  it("treats the APNs key on the Firebase project as configuration, not the device", () => {
    const r = classify(401, err(401, "UNAUTHENTICATED", "THIRD_PARTY_AUTH_ERROR"));
    // THIRD_PARTY_AUTH_ERROR rides a 401, but it is Apple refusing the project's APNs key —
    // a new OAuth token cannot fix it, and retrying would only delay the dead-letter.
    expect(r).toMatchObject({ kind: "dead", errorCode: "THIRD_PARTY_AUTH_ERROR" });
    expect("deviceGone" in r).toBe(false);
  });
});
