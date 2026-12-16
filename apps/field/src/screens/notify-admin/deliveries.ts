import { valueOf } from "../../app/remote.js";
import { state } from "../../app/state.js";
import { formatDate, formatDateTime, formatNumber } from "../../i18n/format.js";
import { href } from "../../router.js";
import { button, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { renderRemote, type RemoteWords } from "../../ui/remote-view.js";
import { channelLabel, severityLabel } from "./endpoints.js";
import { t, th } from "./i18n.js";
import { loadDeliveries, loadOneNotification, loadPrune, notifyAdmin } from "./state.js";
import type { Delivery, PruneCandidate } from "./wire.js";

/**
 * Where notices went, and what tonight's prune would take. Read-only: the scheduler sends and
 * prunes; nothing here changes either. The prune page is the place an administrator checks a
 * horizon BEFORE changing it, which is why it says whether the guard would refuse tonight.
 *
 * A delivery outlives the notice it pushed and the destination it went to, deliberately (0071):
 * a row whose notice is gone says so rather than being dropped, because it is then the only
 * record that the notice was sent anywhere.
 */

const words = (): RemoteWords => ({
  network: t("noNetworkRead"),
  forbidden: t("forAdministrators"),
  mismatch: t("mismatch"),
  serverSaid: (detail) => t("serverSaid", { detail }),
});

export function deliveryStateLabel(value: string): string {
  switch (value) {
    case "pending":
      return t("deliveryState_pending");
    case "in_flight":
      return t("deliveryState_in_flight");
    case "delivered":
      return t("deliveryState_delivered");
    case "dead":
      return t("deliveryState_dead");
    case "abandoned":
      return t("deliveryState_abandoned");
    default:
      return value;
  }
}

function tone(value: string): string {
  return value === "delivered" ? "good" : value === "dead" || value === "abandoned" ? "error" : value === "pending" || value === "in_flight" ? "warn" : "";
}

function deliveryRow(d: Delivery, linkToNotification: boolean): string {
  const meta: string[] = [
    `${escapeHtml(channelLabel(d.endpoint_channel))} · <bdi dir="ltr">${escapeHtml(d.to_address ?? d.endpoint_url)}</bdi>`,
    `${escapeHtml(d.notification_kind)} · ${escapeHtml(severityLabel(d.notification_severity))}${
      d.recipient_display_name !== null ? ` · ${th("deliveryFor", { name: d.recipient_display_name })}` : ""
    }`,
    `${th("deliveryAttempts", { count: d.attempts })}${d.last_status !== null ? ` · ${th("deliveryLastStatus", { status: d.last_status })}` : ""} · ${
      d.delivered_at !== null ? th("deliveryDelivered", { when: formatDateTime(d.delivered_at) }) : th("deliveryWhen", { when: formatDateTime(d.created_at) })
    }`,
  ];
  if (d.last_error !== null && d.last_error !== "") meta.push(escapeHtml(d.last_error));
  if (d.abandoned_reason !== null && d.abandoned_reason !== undefined && d.abandoned_reason !== "") meta.push(escapeHtml(d.abandoned_reason));
  if (!d.notification_present) meta.push(th("notificationGone"));
  if (!d.endpoint_present) meta.push(th("endpointGone"));
  const link =
    linkToNotification && d.notification_present
      ? `<a class="button secondary" href="${href("/admin/notifications/deliveries/:id", { id: d.notification_id })}">${th("oneNotification")}</a>`
      : "";
  return listItem({
    name: `<span class="chip ${tone(d.state)}">${escapeHtml(deliveryStateLabel(d.state))}</span>`,
    meta,
    metaTone: d.state === "dead" ? "error" : "",
    ...(link !== "" ? { actions: link } : {}),
  });
}

function refreshButton(id: string): string {
  return `<div class="actions">${button({ label: th("refresh"), id, variant: "secondary", disabled: !state.online })}</div>`;
}

export function renderDeliveriesPage(): string {
  const count = valueOf(notifyAdmin.deliveries)?.data.length ?? 0;
  return section({
    heading: th("deliveriesHeading", { count }),
    body: `${refreshButton("deliveries-refresh")}${renderRemote(notifyAdmin.deliveries, words(), (d) =>
      d.data.length === 0 ? emptyState(th("deliveriesNone")) : list(d.data.map((row) => deliveryRow(row, true))),
    )}`,
  });
}

export function renderOneNotificationPage(id: string): string {
  const remote = notifyAdmin.oneNotification.get(id) ?? { status: "idle" as const };
  const count = valueOf(remote)?.data.length ?? 0;
  return section({
    heading: th("oneHeading", { count }),
    body: `${refreshButton("one-refresh")}${renderRemote(remote, words(), (d) =>
      d.data.length === 0 ? emptyState(th("oneNone")) : list(d.data.map((row) => deliveryRow(row, false))),
    )}`,
  });
}

/** Why a candidate is kept despite its age, or null when tonight takes it. Exported for the test. */
export function keptBecause(c: PruneCandidate): string | null {
  if (c.subject_open) return t("keptOpen");
  if (c.subject_unknown) return t("keptUnknown");
  if (c.delivery_unsettled) return t("keptUnsettled");
  return null;
}

function percent(value: number): string {
  return formatNumber(Math.round(value * 10) / 10);
}

export function renderPrunePage(): string {
  return `${refreshButton("prune-refresh")}${renderRemote(notifyAdmin.prune, words(), (p) => {
    const verdict = p.wouldRefuse
      ? notice("error", th("pruneRefused", { reason: p.refusalReason ?? "" }))
      : notice("note", th("pruneRuns", { prunable: formatNumber(p.prunableTotal), total: formatNumber(p.inboxTotal), share: percent(p.sharePercent) }));
    const floor = p.floorWaived ? notice("note", th("pruneFloor", { reason: p.floorWaivedReason ?? "" })) : "";
    const override = p.overrideLive ? notice("warn", th("pruneOverride")) : "";
    const delivery = p.delivery.wouldRefuse
      ? notice("error", th("pruneDeliveryRefused", { reason: p.delivery.refusalReason ?? "" }))
      : notice(
          "note",
          th("pruneDelivery", {
            prunable: formatNumber(p.delivery.prunableTotal),
            total: formatNumber(p.delivery.deliveryTotal),
            share: percent(p.delivery.sharePercent),
            kept: formatNumber(p.delivery.keptUnsettled),
          }),
        );
    const candidates = section({
      heading: th("candidatesHeading", { count: p.data.length }),
      body:
        p.data.length === 0
          ? emptyState(th("candidatesNone"))
          : list(
              p.data.map((c) => {
                const kept = keptBecause(c);
                return listItem({
                  name: `${escapeHtml(c.kind)} · ${escapeHtml(severityLabel(c.severity))}`,
                  meta: [
                    `${th("candidateCreated", { date: formatDate(c.created_at) })} · ${c.was_read ? th("candidateRead") : th("candidateUnread")}`,
                    ...(kept !== null ? [th("candidateKept", { why: kept })] : []),
                  ],
                });
              }),
            ),
    });
    return `${section({ body: `${verdict}${floor}${override}${delivery}` })}${candidates}`;
  })}`;
}

export function wireDeliveries(root: HTMLElement, id: string | null): void {
  root.querySelector<HTMLButtonElement>("#deliveries-refresh")?.addEventListener("click", () => void loadDeliveries());
  root.querySelector<HTMLButtonElement>("#prune-refresh")?.addEventListener("click", () => void loadPrune());
  if (id !== null) root.querySelector<HTMLButtonElement>("#one-refresh")?.addEventListener("click", () => void loadOneNotification(id));
}
