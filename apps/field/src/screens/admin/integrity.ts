import { valueOf } from "../../app/remote.js";
import { state } from "../../app/state.js";
import { ago, formatDateTime } from "../../i18n/format.js";
import { button, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { renderRemote, type RemoteWords } from "../../ui/remote-view.js";
import { t, th } from "./i18n.js";
import { admin } from "./state.js";
import type { ReceiptReport, ReferentialFinding } from "./wire.js";

/**
 * The two integrity checks the scheduler runs at night, read by a person (0066, 0067).
 *
 * A finding nobody can read is the gap one layer up from a check nobody runs, so this screen's
 * job is mostly to SAY: which references are clean, which point at nothing in the ERP, which
 * could not be checked and why — and, for the erasure receipts, whether this build can verify
 * anything at all right now. Nothing here is actionable from the device; the remedies are in
 * the ERP, in a mirror refresh, or with the erasure tool.
 *
 * UNVERIFIABLE IS NOT CLEAN, and it is drawn in its own tone. A reference whose last run could
 * not trust the copy of the ERP's records must read as unchecked, not fall back to the clean run
 * before it — the route already returns only the newest finding per reference, and this screen
 * shows that finding as it is.
 */

const words = (): RemoteWords => ({
  network: t("noNetworkRead"),
  forbidden: t("forAdministrators"),
  mismatch: t("mismatch"),
  serverSaid: (detail) => t("serverSaid", { detail }),
});

const VERDICT_TONE: Readonly<Record<string, string>> = { clean: "good", orphans: "error", unverifiable: "warn" };

function verdictChip(verdict: string): string {
  const label =
    verdict === "clean" ? t("verdict_clean") : verdict === "orphans" ? t("verdict_orphans") : verdict === "unverifiable" ? t("verdict_unverifiable") : verdict;
  return `<span class="chip ${VERDICT_TONE[verdict] ?? ""}">${escapeHtml(label)}</span>`;
}

/** How long ago the ERP copy was refreshed, from its age in seconds. Exported for the test. */
export function ageOf(seconds: number, now: number): string {
  return ago(now - seconds * 1000, now);
}

function findingRow(f: ReferentialFinding, now: number): string {
  const checked = Number(f.checked_count);
  const orphans = Number(f.orphan_count);
  const metas = [`${verdictChip(f.verdict)}${th("ranAt", { when: formatDateTime(f.ran_at) })}`];
  if (Number.isFinite(checked)) {
    metas.push(
      `${th("checkedCount", { count: checked })}${orphans > 0 ? ` · <span class="error">${th("orphanCount", { count: orphans })}</span>` : ""}`,
    );
  }
  if (f.snapshot_age_seconds !== null && Number.isFinite(Number(f.snapshot_age_seconds))) {
    metas.push(th("snapshotAge", { age: ageOf(Number(f.snapshot_age_seconds), now) }));
  }
  return listItem({
    name: `<bdi>${escapeHtml(`${f.source_table}.${f.source_column}`)}</bdi> → ${escapeHtml(f.erp_entity)}`,
    meta: metas,
  });
}

/** Orphans first, then unverifiable, then clean: the order a reader acts in. Exported for the test. */
export function orderFindings(findings: readonly ReferentialFinding[]): readonly ReferentialFinding[] {
  const rank = (v: string): number => (v === "orphans" ? 0 : v === "unverifiable" ? 1 : v === "clean" ? 2 : 3);
  return [...findings].sort(
    (a, b) => rank(a.verdict) - rank(b.verdict) || `${a.source_table}.${a.source_column}`.localeCompare(`${b.source_table}.${b.source_column}`),
  );
}

function receiptVerdictLabel(verdict: string): string {
  switch (verdict) {
    case "verified":
      return t("receiptVerdict_verified");
    case "self_test_failed":
      return t("receiptVerdict_self_test_failed");
    case "unreproducible":
      return t("receiptVerdict_unreproducible");
    case "tampered":
      return t("receiptVerdict_tampered");
    default:
      return verdict;
  }
}

function renderReceipts(report: ReceiptReport): string {
  const latest = report.latest;
  const head =
    latest === null
      ? notice("note", th("receiptsNone"))
      : `<p><span class="chip ${latest.verdict === "verified" ? "good" : "error"}">${escapeHtml(receiptVerdictLabel(latest.verdict))}</span>${th(
          "ranAt",
          { when: formatDateTime(latest.ran_at) },
        )}</p><p class="meta">${th("receiptsChecked", {
          receipts: latest.receipts_checked,
          tenants: latest.tenants_checked,
          failed: latest.receipts_failed,
        })}</p>`;
  const selfTest = Object.entries(report.selfTest).map(([version, result]) =>
    listItem({
      name: th("formatVersion", { version }),
      meta: `<span class="chip ${result === "ok" ? "good" : "error"}">${escapeHtml(
        result === "ok" ? t("selfTest_ok") : result === "mismatch" ? t("selfTest_mismatch") : t("selfTest_threw"),
      )}</span>`,
    }),
  );
  return `${head}<h3 class="meta">${th("selfTestHeading")}</h3>${list(selfTest)}${notice("note", th("receiptsNote"))}`;
}

/** `/admin/integrity`. */
export function renderIntegrityPage(now: number): string {
  const references = renderRemote(admin.references, words(), (r) => {
    const findings = orderFindings(r.findings);
    const body = findings.length === 0 ? emptyState(th("referencesNone")) : list(findings.map((f) => findingRow(f, now)));
    const unmirrored =
      r.unmirrored.length === 0
        ? ""
        : section({
            heading: th("unmirroredHeading", { count: r.unmirrored.length }),
            body: `${list(
              r.unmirrored.map((u) =>
                listItem({
                  name: `<bdi>${escapeHtml(`${u.source_table}.${u.source_column}`)}</bdi> → ${escapeHtml(u.erp_entity)}`,
                  meta: escapeHtml(u.question),
                }),
              ),
            )}${notice("note", th("unmirroredNote"))}`,
          });
    return `${body}${notice("note", th("referencesNote"))}${unmirrored}`;
  });
  return `${section({
    heading: th("referencesHeading", { count: valueOf(admin.references)?.findings.length ?? 0 }),
    body: `${references}<div class="actions">${button({ label: th("refresh"), id: "integrity-refresh", variant: "secondary", disabled: !state.online })}</div>`,
  })}${section({ heading: th("receiptsHeading"), body: renderRemote(admin.receipts, words(), renderReceipts) })}`;
}
