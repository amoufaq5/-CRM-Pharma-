import type { CountDetail, ObligationHistoryEntry, SampleUnit, SampleUnitHistory, SignatureRecord } from "@crm/client";

import { formatDate, formatDateTime, formatDecimal } from "../../../i18n/format.js";
import { href } from "../../../router.js";
import { emptyState, list, listItem, notice, section } from "../../../ui/components.js";
import { escapeHtml } from "../../../ui/html.js";
import { t, th, tk } from "./i18n.js";
import { facts, linkButton } from "./parts.js";

/**
 * The custody records a rep — or the manager checking them — opens to see one thing whole: a
 * count and its findings, an obligation and how it was discharged, the signatures filed for a
 * hand-over, and where each controlled unit has been. Read-only: every one is a record.
 */

/** A signed variance, `+2.000` or `−1.000`, so a shortfall reads as one. */
export function variance(value: string): string {
  const n = Number(value);
  if (n === 0) return formatDecimal("0.000");
  return `${n > 0 ? "+" : "−"}${formatDecimal(value.replace(/^-/, ""))}`;
}

export function renderCountDetail(count: CountDetail): string {
  const units = count.units ?? [];
  const lines = count.lines;
  const parts = [
    section({
      heading: th("countHeading"),
      body: facts([
        [th("countedOn"), escapeHtml(formatDateTime(count.counted_at))],
        [th("countStatus"), escapeHtml(tk(`countStatus_${count.status}`))],
        [th("committedOn"), count.committed_at !== null ? escapeHtml(formatDateTime(count.committed_at)) : th("notYet")],
        ...(count.note !== null ? ([[th("note"), escapeHtml(count.note)]] as [string, string][]) : []),
      ]),
    }),
    lines.length === 0
      ? section({ body: emptyState(th("countNoLines")) })
      : section({
          heading: th("countLinesHeading", { count: lines.length }),
          body: list(
            lines.map((line) => {
              const differs = Number(line.variance) !== 0;
              return listItem({
                name: `<bdi>${escapeHtml(line.lot_number)}</bdi>`,
                meta: [
                  th("countLineMeta", {
                    counted: formatDecimal(line.counted_quantity),
                    expected: formatDecimal(line.expected_quantity),
                    variance: variance(line.variance),
                  }),
                  ...(line.device_expected_quantity !== null
                    ? [th("countDeviceMeta", { quantity: formatDecimal(line.device_expected_quantity) })]
                    : []),
                ],
                ...(differs ? { metaTone: "error" as const } : {}),
              });
            }),
          ),
        }),
  ];
  if (units.length > 0) {
    parts.push(
      section({
        heading: th("countUnitsHeading", { count: units.length }),
        body: `${notice("note", th("countUnitsNote"))}<p class="serial-cloud">${units
          .map((u) => `<code>${escapeHtml(u.serial)}</code>`)
          .join(" ")}</p>`,
      }),
    );
  }
  return parts.join("");
}

/** An obligation chain: each deadline, and what discharged it. */
export function renderObligationHistory(entries: readonly ObligationHistoryEntry[]): string {
  if (entries.length === 0) return section({ body: emptyState(th("obligationEmpty")) });
  return section({
    heading: th("obligationHeading", { count: entries.length }),
    body: `${notice("note", th("obligationNote"))}${list(
      entries.map((e) =>
        listItem({
          name: th("obligationName", { sequence: e.sequence_number, quantity: formatDecimal(e.quantity_at_discovery) }),
          meta: [
            th("obligationDates", { expired: formatDate(e.expired_on), due: formatDate(e.due_by) }),
            e.status === "resolved"
              ? th("obligationResolved", {
                  date: e.resolved_on !== null ? formatDate(e.resolved_on) : t("unknown"),
                  how: e.resolving_transaction_kind !== null ? tk(`movement_${e.resolving_transaction_kind}`) : (e.resolution ?? t("unknown")),
                })
              : th(e.status === "overdue" ? "obligationOverdueNow" : "obligationOpenNow"),
          ],
          ...(e.status === "overdue" ? { metaTone: "error" as const } : {}),
        }),
      ),
    )}`,
  });
}

/** The signature images filed for one hand-over: the live one, and any it replaced. */
export function renderSignatures(records: readonly SignatureRecord[]): string {
  if (records.length === 0) return section({ body: `${notice("warn", th("signaturesNone"))}` });
  return section({
    heading: th("signaturesHeading", { count: records.length }),
    body: `${notice("note", th("signaturesNote"))}${list(
      records.map((r) =>
        listItem({
          name: th(r.superseded_by_attachment_id === null ? "signatureCurrent" : "signatureReplaced", {
            date: formatDateTime(r.uploaded_at),
          }),
          meta: [
            th("signatureMeta", { type: r.content_type, size: r.byte_size }),
            `<code dir="ltr">sha256 ${escapeHtml(r.content_sha256.slice(0, 16))}…</code>`,
            ...(r.superseded_reason !== null ? [escapeHtml(r.superseded_reason)] : []),
          ],
        }),
      ),
    )}`,
  });
}

/** The controlled units this rep answers for. */
export function renderUnits(units: readonly SampleUnit[]): string {
  if (units.length === 0) return section({ body: emptyState(th("unitsEmpty")) });
  return section({
    heading: th("unitsHeading", { count: units.length }),
    body: `${notice("note", th("unitsNote"))}${list(
      units.map((u) =>
        listItem({
          name: `<bdi>${escapeHtml(u.serial)}</bdi> · <bdi>${escapeHtml(u.lot_number)}</bdi>`,
          meta: escapeHtml(tk(`unitStatus_${u.status}`)),
          ...(u.id.startsWith("local-") ? {} : { actions: linkButton(href("/samples/units/:id", { id: u.id }), th("unitHistory")) }),
        }),
      ),
    )}`,
  });
}

/** Where one unit has been, and who answered for it at each step. */
export function renderUnitHistory(unit: SampleUnitHistory): string {
  const now = section({
    body: facts([
      [th("serial"), `<bdi dir="ltr">${escapeHtml(unit.serial)}</bdi>`],
      [th("lot"), `<bdi>${escapeHtml(unit.lot_number)}</bdi>`],
      [th("unitNow"), escapeHtml(tk(`unitStatus_${unit.status}`))],
      ...(unit.holder_name !== null ? [[th("unitHolder"), escapeHtml(unit.holder_name)] as const] : []),
    ]),
  });
  const moves = unit.history;
  if (moves.length === 0) return now + section({ body: emptyState(th("unitHistoryEmpty")) });
  return now + section({
    heading: th("unitHistoryHeading", { count: moves.length }),
    body: list(
      moves.map((m) =>
        listItem({
          name: escapeHtml(tk(`movement_${m.kind}`)),
          meta: [
            th("unitMoveMeta", {
              from: tk(`unitStatus_${m.from_status}`),
              to: tk(`unitStatus_${m.to_status}`),
              date: formatDateTime(m.occurred_at),
            }),
            th("accountable", { name: m.accountable_name }),
            ...(m.witness_name !== null ? [th("witnessedBy", { name: m.witness_name })] : []),
            ...(m.recipient_name !== null ? [th("handedTo", { name: m.recipient_name })] : []),
          ],
        }),
      ),
    ),
  });
}
