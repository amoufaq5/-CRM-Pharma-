import type { Holding, OutboxEntry } from "@crm/client";

import { ago, formatDecimal } from "../../i18n/format.js";
import { checkHandOut, fromThousandths } from "../../offline/holdings.js";
import { freshness, type Freshness, type OfflinePolicy } from "../../offline/policy.js";
import { href } from "../../router.js";
import { t, th } from "./i18n.js";

/**
 * The "last synced" line on every signed-in screen, and the gate a hand-out passes through.
 *
 * The line is always there, not only when something is wrong: a rep deciding whether to trust the
 * price on screen needs to see "3 hours ago" as much as "8 days ago". Its tone follows the
 * tenant's policy — quiet when fresh, a warning past the first figure, an error past the second,
 * when dependent actions stop.
 */
export function renderFreshnessBanner(cachedAt: number | null, now: number, policy: OfflinePolicy): string {
  const f = freshness(cachedAt, now, policy);
  const when = ago(cachedAt, now);
  const [tone, html] =
    f.level === "never"
      ? (["warn", th("bannerNever")] as const)
      : f.level === "fresh"
        ? (["note", th("bannerFresh", { ago: when })] as const)
        : f.level === "warn"
          ? (["warn", th("bannerWarn", { ago: when })] as const)
          : (["error", th("bannerBlocked", { ago: when })] as const);
  return `<a class="sync-age ${tone}" href="${href("/device")}" role="status" data-freshness="${f.level}">${html}</a>`;
}

export type HandOutDecision = { readonly ok: true } | { readonly ok: false; readonly message: string };

/**
 * Whether a sample hand-out may be queued (ADR-0006): only while the reference data is within the
 * tenant's block figure, only for a lot in the rep's CONFIRMED stock, and never above it after
 * what is already waiting to be sent.
 */
export function decideHandOut(input: {
  readonly cachedAt: number | null;
  readonly now: number;
  readonly policy: OfflinePolicy;
  readonly confirmed: readonly Holding[];
  readonly onScreen: readonly Holding[];
  readonly outbox: readonly OutboxEntry[];
  readonly lotId: string;
  readonly quantity: string;
}): HandOutDecision {
  const f: Freshness = freshness(input.cachedAt, input.now, input.policy);
  if (f.level === "never") return { ok: false, message: t("handOutNeverSynced") };
  if (f.level === "blocked") return { ok: false, message: t("handOutStale", { ago: ago(input.cachedAt, input.now) }) };
  const check = checkHandOut(input);
  if (check.ok) return { ok: true };
  if (check.reason === "invalid_quantity") return { ok: true }; // the body schema says what is wrong, in its own words
  if (check.reason === "not_confirmed") return { ok: false, message: t("handOutNotConfirmed") };
  return { ok: false, message: t("handOutAbove", { available: formatDecimal(fromThousandths(check.available)) }) };
}

/** Plain text for a policy figure in hours, e.g. "24 hours". */
export function hoursText(hours: number): string {
  return t("hours", { count: hours });
}
