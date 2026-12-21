import { PresentationList, type PresentationView } from "@crm/client";

import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { formatDateTime } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { registerWire } from "../../shell/slots.js";
import { registerVisitSection, type VisitSectionVisit } from "../../shell/visit-sections.js";
import { actions, button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { isOnDevice, library, loadLibrary } from "./library.js";
import { visitTakesPresentation } from "./model.js";
import { openPresenter } from "./presenter.js";

/**
 * "Materials shown" on a visit's own screen (docs/ADR-0014 §6): what the server holds, what is
 * still queued on this device, and the button that opens the presenter for this visit.
 */
const shown: Map<
  string,
  { readonly data: readonly PresentationView[] | null; readonly loading: boolean; readonly failed: boolean; readonly queuedAtRead: number }
> = new Map();

const queuedFor = (visitId: string): number => state.outbox.filter((e) => e.kind === "presentation" && e.body.visitId === visitId).length;

async function loadShown(visitId: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const queuedAtRead = queuedFor(visitId);
  shown.set(visitId, { data: shown.get(visitId)?.data ?? null, loading: true, failed: false, queuedAtRead });
  const result = await transport.request("GET", `/v1/visits/${encodeURIComponent(visitId)}/presentations`);
  const parsed = result.kind === "ok" ? PresentationList.safeParse(result.body) : null;
  shown.set(
    visitId,
    parsed?.success === true
      ? { data: parsed.data.data, loading: false, failed: false, queuedAtRead }
      : { data: null, loading: false, failed: true, queuedAtRead },
  );
  render();
}

function minutes(ms: number): string {
  return t("shownFor", { s: Math.max(1, Math.round(ms / 1000)) });
}

function renderSection(v: VisitSectionVisit): string {
  const queued = state.outbox.filter((e) => e.kind === "presentation" && e.body.visitId === v.id);
  const known = shown.get(v.id);
  // Read again whenever this visit's queued presentations changed: one that left the queue is on
  // the server now.
  const stale = known !== undefined && !known.loading && queued.length !== known.queuedAtRead;
  if (!v.queued && state.online && (known === undefined || stale)) void loadShown(v.id);

  const rows: string[] = [];
  for (const p of known?.data ?? []) {
    const items = [...new Map(p.slides.map((s) => [s.versionId, s])).values()];
    rows.push(
      listItem({
        name: escapeHtml(items.map((s) => s.title).join(" · ")),
        meta: [
          `${escapeHtml(formatDateTime(p.startedAt))} · ${minutes(p.totalMs)} · ${th("slidesCount", { count: p.slides.length })}`,
          ...(p.flagged ? [`<span class="error">${th("flaggedLine")}</span>`] : []),
        ],
      }),
    );
  }
  for (const e of queued) {
    if (e.kind !== "presentation") continue;
    const total = e.body.slides.reduce((n, s) => n + s.shownMs, 0);
    const titles = e.body.slides
      .map((s) => library.data?.data.find((l) => l.versionId === s.versionId)?.title ?? s.versionId.slice(0, 8))
      .filter((x, i, all) => all.indexOf(x) === i);
    rows.push(listItem({ name: escapeHtml(titles.join(" · ")), meta: [`${th("queuedLine")} · ${minutes(total)}`] }));
  }

  const takes = visitTakesPresentation(v.status);
  const available = (library.data?.data ?? []).filter((e) => isOnDevice(e) || state.online);
  const button_ = takes
    ? actions(
        button({
          label: th("presentMaterials"),
          id: "content-present-visit",
          data: { presentVisit: v.id },
          disabled: available.length === 0 && library.data !== null,
        }),
      )
    : "";
  const empty = rows.length === 0 ? notice("note", th(known?.failed === true ? "shownUnreadable" : "nothingShownYet")) : "";
  return section({ heading: th("materialsShownHeading"), body: `${empty}${rows.length > 0 ? list(rows) : ""}${button_}` });
}

registerVisitSection({ id: "content-materials", order: 30, render: (v) => renderSection(v) });

registerWire({
  id: "content-present-visit",
  wire: (root) => {
    const b = root.querySelector<HTMLButtonElement>("button[data-present-visit]");
    b?.addEventListener("click", () => {
      const visitId = b.dataset["presentVisit"];
      if (visitId === undefined) return;
      void (async () => {
        if (library.data === null) await loadLibrary();
        const all = library.data?.data ?? [];
        // The rep's own material first, and only what can be shown from here: on the device, or
        // fetchable because there is a network.
        const usable = [...all.filter((e) => e.relevant), ...all.filter((e) => !e.relevant)].filter((e) => isOnDevice(e) || state.online);
        if (usable.length === 0) {
          say("warn", t("nothingToPresent"));
          render();
          return;
        }
        await openPresenter({ entries: usable, visitId, source: "device" });
      })();
    });
  },
});
