import { randomUUID } from "node:crypto";

import {
  SmtpConversation,
  assertUsableRelay,
  encodeHeaderValue,
  isMailbox,
  rfc5322Date,
  toCrlf,
  type DkimSigner,
  type SmtpRelayConfig,
} from "@crm/notify";

import type { ResetMailer } from "./service.js";

/**
 * The password-reset email, over the CRM's own SMTP client (`@crm/notify`'s conversation).
 *
 * Behind a flag, `CRM_PASSWORD_RESET_EMAIL=on`, and off by default, because email is the
 * weakest link a password reset can travel over: whoever reads the mailbox owns the account.
 * A deployment that turns it on is deciding that its reps' notify addresses (0065, set by an
 * administrator and attributed) are theirs alone. Without it the reset is an administrator's
 * act — a new temporary password, handed over in person — which assumes no email at all.
 *
 * The message carries the link and nothing else from the CRM: no name of the company, no
 * account detail, because a reset email is also what a phisher copies.
 */
export function composeResetMessage(input: {
  readonly from: string;
  readonly to: string;
  readonly displayName: string;
  readonly link: string;
  readonly expiresAt: Date;
  readonly nowMs: number;
}): string {
  const body = toCrlf(
    [
      `${input.displayName},`,
      "",
      "Somebody asked to reset the password you use to sign in to the CRM.",
      "If it was you, open this link on your phone or computer:",
      "",
      input.link,
      "",
      `It works once, until ${input.expiresAt.toISOString().replace("T", " ").slice(0, 16)} UTC.`,
      "If it was not you, ignore this message: your password has not changed.",
      "",
      "Sent by the CRM. Replies are not read.",
    ].join("\n"),
  );
  const ascii = !/[^\x00-\x7f]/.test(body);
  const headers: readonly (readonly [string, string])[] = [
    ["From", `<${input.from}>`],
    ["To", `<${input.to}>`],
    ["Subject", encodeHeaderValue("Reset your CRM password")],
    ["Date", rfc5322Date(input.nowMs)],
    ["Message-ID", `<${randomUUID()}@${input.from.slice(input.from.lastIndexOf("@") + 1)}>`],
    ["MIME-Version", "1.0"],
    ["Content-Type", 'text/plain; charset="utf-8"'],
    ["Content-Transfer-Encoding", ascii ? "7bit" : "base64"],
    ["Auto-Submitted", "auto-generated"],
  ];
  const encoded = ascii
    ? body
    : (Buffer.from(body, "utf8").toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
  return `${headers.map(([n, v]) => `${n}: ${v}`).join("\r\n")}\r\n\r\n${encoded}`;
}

export class SmtpResetMailer implements ResetMailer {
  private readonly transport;

  constructor(
    private readonly relay: SmtpRelayConfig,
    private readonly password: string | undefined,
    private readonly timeoutMs = 10_000,
    /**
     * The deployment's DKIM key (docs/ADR-0008), when one is configured. The reset link leaves
     * from the same domain as the scheduler's mail, and a domain that publishes DKIM with a
     * strict DMARC policy has its unsigned mail rejected — so this mail is signed like that one.
     */
    private readonly dkim: DkimSigner | null = null,
  ) {
    this.transport = assertUsableRelay(relay);
  }

  async sendResetLink(input: { readonly to: string; readonly displayName: string; readonly link: string; readonly expiresAt: Date }): Promise<void> {
    if (!isMailbox(input.to)) throw new Error("the rep's notify address is not a mailbox this process can address");
    const now = Date.now();
    const conn = await SmtpConversation.connect({
      relay: this.relay,
      transport: this.transport,
      perWaitMs: this.timeoutMs,
      deadlineAt: now + 6 * this.timeoutMs,
      tlsOptions: {},
    });
    try {
      const session = await conn.negotiate(this.password);
      if ("kind" in session) throw new Error(session.error ?? "the relay refused the session");
      const env = await conn.envelope(input.to);
      if ("kind" in env) throw new Error(env.error ?? "the relay refused the recipient");
      const built = composeResetMessage({ ...input, from: this.relay.from, nowMs: now });
      // Signed last, over exactly the bytes that go down the wire, as `SmtpSender` does.
      const sent = await conn.transmit(this.dkim === null ? built : this.dkim.sign(built, now));
      if ("kind" in sent) throw new Error(sent.error ?? "the relay refused the message");
      await conn.quit();
    } finally {
      conn.destroy();
    }
  }
}
