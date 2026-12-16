import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { FetchLike, WebhookPayload } from "@crm/notify";

import { PushSender, PUSH_CHANNEL } from "./sender.js";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const KEY = JSON.stringify({
  type: "service_account",
  project_id: "crm-push",
  private_key: PEM,
  client_email: "push@crm-push.iam.gserviceaccount.com",
  token_uri: "https://oauth2.example.test/token",
});

function fakeFcm(answer: { status: number; body: unknown } = { status: 200, body: { name: "m/1" } }) {
  const sent: { url: string; body: string; headers: Record<string, string> }[] = [];
  const fetch: FetchLike = async (url, init) => {
    if (url.startsWith("https://oauth2.example.test")) {
      return { status: 200, text: async () => JSON.stringify({ access_token: "ya29.fake", expires_in: 3600 }) };
    }
    sent.push({ url, body: init.body, headers: init.headers });
    return { status: answer.status, text: async () => JSON.stringify(answer.body) };
  };
  return { fetch, sent };
}

/** A signal as raise.ts writes it: full of things that must never reach a lock screen. */
const SENSITIVE: WebhookPayload = {
  deliveryId: "d-1",
  notificationId: "4c1e8f0e-0000-4000-8000-000000000001",
  tenantId: "t-1",
  kind: "sample_transfer_awaiting_acceptance",
  severity: "urgent",
  subject: "Dr Layla Haddad has not signed for lot L-221",
  body: "Patient follow-up at Al Noor Clinic; 3 units of Zelvatrin 10mg",
  recipient: { repProfileId: "r-1", displayName: "Omar Al-Farsi" },
  subjectRef: { table: "sample_transaction", id: "tx-9" },
  payload: { lotNumber: "L-221", hcpName: "Layla Haddad", locale: "ar" },
  createdAt: "2026-12-16T08:00:00.000Z",
};

const endpoint = { id: "dev-1", url: "fcm:device-token-0123456789abcdef", secretEnv: "FCM_KEY" };

describe("the push sender", () => {
  it("is a ChannelSender on the push channel", () => {
    expect(new PushSender({ fetch: fakeFcm().fetch }).channel).toBe(PUSH_CHANNEL);
  });

  it("sends nothing from the signal but its id and kind — no name, no lot, no subject, no body", async () => {
    const fcm = fakeFcm();
    const sender = new PushSender({ fetch: fcm.fetch, env: { FCM_KEY: KEY } });
    expect(await sender.send(SENSITIVE, endpoint)).toEqual({ kind: "delivered", status: 200 });

    expect(fcm.sent).toHaveLength(1);
    const wire = fcm.sent[0]!.body;
    for (const secret of ["Layla", "Haddad", "L-221", "Al Noor", "Zelvatrin", "Omar", "Al-Farsi", "sample_transaction", "tx-9", "urgent"]) {
      expect(wire, `"${secret}" reached FCM`).not.toContain(secret);
    }
    const msg = (JSON.parse(wire) as { message: { token: string; notification: { title: string; body: string }; data: Record<string, string> } })
      .message;
    expect(msg.token).toBe("device-token-0123456789abcdef");
    expect(msg.data).toEqual({
      notificationId: SENSITIVE.notificationId,
      kind: "sample_transfer_awaiting_acceptance",
      route: `/push/${SENSITIVE.notificationId}`,
    });
    // The device's language, from the one payload key the sender reads.
    expect(msg.notification.title).toBe("عينات بانتظار قبولك");
  });

  it("writes English when the device did not say, or said something else", async () => {
    const fcm = fakeFcm();
    const sender = new PushSender({ fetch: fcm.fetch, env: { FCM_KEY: KEY } });
    await sender.send({ ...SENSITIVE, payload: { locale: "fr" } }, endpoint);
    expect(JSON.parse(fcm.sent[0]!.body).message.notification.title).toBe("Samples are waiting for you to accept");
  });

  it("refuses, as dead, a destination that is not an FCM token or a credential that is not set", async () => {
    const fcm = fakeFcm();
    const sender = new PushSender({ fetch: fcm.fetch, env: {} });
    expect((await sender.send(SENSITIVE, { ...endpoint, url: "https://example.test" })).kind).toBe("dead");
    const missing = await sender.send(SENSITIVE, endpoint);
    expect(missing).toMatchObject({ kind: "dead" });
    expect(missing.error).toContain("FCM_KEY is not set");
    expect(fcm.sent).toHaveLength(0);
  });

  it("refuses a credential that is not a service account, without quoting it", async () => {
    const sender = new PushSender({ fetch: fakeFcm().fetch, env: { FCM_KEY: "{\"private_key\":\"-----BEGIN PRIVATE KEY-----x\"}" } });
    const r = await sender.send(SENSITIVE, endpoint);
    expect(r.kind).toBe("dead");
    expect(r.error).not.toContain("BEGIN PRIVATE KEY");
  });

  it("says when the device is gone, so the registration can be ended", async () => {
    const fcm = fakeFcm({
      status: 404,
      body: { error: { code: 404, status: "NOT_FOUND", message: "Requested entity was not found.", details: [{ errorCode: "UNREGISTERED" }] } },
    });
    const sender = new PushSender({ fetch: fcm.fetch, env: { FCM_KEY: KEY } });
    expect(await sender.send(SENSITIVE, endpoint)).toMatchObject({ kind: "dead", status: 404, deviceGone: "unregistered" });
  });
});
