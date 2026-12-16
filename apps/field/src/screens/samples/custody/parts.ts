import { escapeHtml } from "../../../ui/html.js";

/**
 * Small pieces the custody screens share. Each returns trusted HTML from trusted HTML: the
 * caller escapes every value that came from the server or the rep.
 */

/** A link that looks and sizes like a button — at least 44px, like every control here. */
export function linkButton(hrefValue: string, labelHtml: string, variant: "primary" | "secondary" = "secondary"): string {
  return `<a class="button${variant === "secondary" ? " secondary" : ""}" href="${escapeHtml(hrefValue)}">${labelHtml}</a>`;
}

/** A labelled list of facts. Rows are `[label html, value html]`. */
export function facts(rows: readonly (readonly [string, string])[]): string {
  return `<dl class="facts rows">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
}

/** A text area for serials, one per line (or separated by commas or spaces). */
export function serialsField(name: string, labelHtml: string): string {
  return `<label>${labelHtml}
    <textarea name="${escapeHtml(name)}" dir="ltr" autocomplete="off" spellcheck="false" class="serials-input"></textarea>
  </label>`;
}

/**
 * Serials as typed: split on whitespace and commas, blanks dropped, duplicates KEPT — the
 * server refuses a serial named twice, and dropping one here would hide a mis-read pack.
 */
export function parseSerials(raw: string): readonly string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** A checkbox per serial, for picking which units of a controlled lot leave. */
export function serialPicker(name: string, serials: readonly string[], checked: ReadonlySet<string> = new Set()): string {
  return `<div class="serials">${serials
    .map(
      (serial) =>
        `<label class="check"><input type="checkbox" name="${escapeHtml(name)}" value="${escapeHtml(serial)}"${
          checked.has(serial) ? " checked" : ""
        } /><bdi>${escapeHtml(serial)}</bdi></label>`,
    )
    .join("")}</div>`;
}

const OUT_KINDS = new Set(["disbursement", "transfer_out", "return_to_warehouse", "destruction", "expiry_writeoff", "adjustment_out"]);

/**
 * A ledger row's quantity, signed from this rep's side.
 *
 * Only a rep's OWN rows move their bag. The ledger also carries rows where they are only the
 * counterparty — a colleague's transfer on its way to them, or the colleague's acceptance of
 * one they sent — and those change nothing in their bag: what was sent already left on their
 * own `transfer_out`, and what is coming enters on their own `transfer_in`. Signing either
 * would count the same stock twice, so a row that is not theirs carries no sign at all.
 */
export function signedQuantity(kind: string, ownRow: boolean, quantity: string): string {
  if (!ownRow) return quantity;
  // Isolated left-to-right: the sign is bidi-neutral, so in an Arabic line it would otherwise
  // drift to the far side of the digits and read as "2.000−".
  return `\u2066${OUT_KINDS.has(kind) ? "−" : "+"}${quantity}\u2069`;
}
