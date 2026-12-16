/**
 * The two rules every template in this app follows.
 *
 * 1. Anything that came from outside this bundle — a server field, a name, something the rep
 *    typed — goes through `escapeHtml` before it touches a template. The translators' `th`
 *    does it for parameters; anything else does it here.
 * 2. A missing value is shown as `—`, never as an empty string or "undefined": a blank reads
 *    as "nothing to say", when the fact is that the device does not know.
 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

export function text(value: string | null | undefined, fallback = "—"): string {
  return value === null || value === undefined || value === "" ? fallback : value;
}

/** `disabled` or nothing, for a button whose availability is computed. */
export function disabledIf(condition: boolean): string {
  return condition ? "disabled" : "";
}

/** `data-name="value"` with the value escaped. */
export function dataAttr(name: string, value: string): string {
  return `data-${name}="${escapeHtml(value)}"`;
}
