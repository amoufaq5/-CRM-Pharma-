import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";

import { DkimSigner } from "@crm/notify";
import { afterEach, describe, expect, it } from "vitest";

import { SmtpResetMailer } from "./mailer.js";

/**
 * The reset mail leaves from the deployment's own domain, like the scheduler's notification mail,
 * so it is DKIM-signed with the same key when one is configured (docs/ADR-0007 meets
 * docs/ADR-0008). A loopback relay that speaks just enough SMTP to accept one message.
 */
function fakeRelay(): Promise<{ server: Server; port: number; received: Promise<string> }> {
  let deliver: (message: string) => void = () => undefined;
  const received = new Promise<string>((resolve) => (deliver = resolve));
  const server = createServer((socket: Socket) => {
    let inData = false;
    let data = "";
    let buffer = "";
    socket.write("220 relay.test ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (inData) {
        const end = buffer.indexOf("\r\n.\r\n");
        if (end < 0) return;
        data = buffer.slice(0, end);
        buffer = buffer.slice(end + 5);
        inData = false;
        socket.write("250 queued\r\n");
        deliver(data);
      }
      let nl: number;
      while (!inData && (nl = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === "EHLO") socket.write("250-relay.test\r\n250 8BITMIME\r\n");
        else if (verb === "DATA") {
          inData = true;
          socket.write("354 go ahead\r\n");
        } else if (verb === "QUIT") {
          socket.write("221 bye\r\n");
          socket.end();
        } else socket.write("250 ok\r\n");
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: typeof address === "object" && address !== null ? address.port : 0, received });
    }),
  );
}

let open: Server | null = null;
afterEach(() => {
  open?.close();
  open = null;
});

const input = {
  to: "rep@pharma.example",
  displayName: "Rana Rep",
  link: "https://crm.pharma.example/#/reset?t=abc",
  expiresAt: new Date("2026-12-16T12:00:00.000Z"),
};

describe("SmtpResetMailer", () => {
  it("signs the reset mail with the deployment's DKIM key when one is configured", async () => {
    const relay = await fakeRelay();
    open = relay.server;
    const signer = new DkimSigner({
      domain: "pharma.example",
      selector: "crm2026",
      privateKey: generateKeyPairSync("ed25519").privateKey,
    });
    const mailer = new SmtpResetMailer(
      { host: "127.0.0.1", port: relay.port, transport: "plaintext", from: "crm@pharma.example" },
      undefined,
      2_000,
      signer,
    );
    await mailer.sendResetLink(input);
    const message = await relay.received;
    expect(message.startsWith("DKIM-Signature:")).toBe(true);
    expect(message).toContain("d=pharma.example");
    expect(message).toContain("s=crm2026");
  });

  it("sends it unsigned when no key is configured", async () => {
    const relay = await fakeRelay();
    open = relay.server;
    const mailer = new SmtpResetMailer({ host: "127.0.0.1", port: relay.port, transport: "plaintext", from: "crm@pharma.example" }, undefined, 2_000);
    await mailer.sendResetLink(input);
    expect(await relay.received).not.toContain("DKIM-Signature:");
  });
});
