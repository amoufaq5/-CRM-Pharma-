import { Uuid } from "@crm/client";
import { z } from "zod";

import { idle, readInto, send, valueOf, type Remote } from "../../app/remote.js";
import { state } from "../../app/state.js";
import { formatDateTime } from "../../i18n/format.js";
import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { button, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { renderRemote, type RemoteWords } from "../../ui/remote-view.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * Why an ERP write failed — every time — and the tenant-wide list of recent refusals.
 *
 * `revive_count` says a retry has been pressed; it cannot say whether pressing it again is worth
 * anything. The history can, and the server says which shape it is (`summary`): the same wall
 * twice means the cause was never fixed, a different cause each time means something is moving.
 * This screen leads with that sentence, because it is the answer to "should I press it again".
 */

/** One death, from `crm.outbox_dead_letter`. */
export const DeadLetterAttempt = z
  .object({
    id: Uuid,
    outbox_id: Uuid,
    attempt: z.number().int(),
    dispatch_attempts: z.number().int(),
    died_at: z.string(),
    reason: z.string().nullable(),
    entity: z.string(),
    operation: z.string(),
    target_record_id: z.string().nullish(),
    source_table: z.string(),
    revived_at: z.string().nullish(),
    revived_by_name: z.string().nullish(),
    is_repeat_of_previous: z.boolean().nullish(),
  })
  .passthrough();
export type DeadLetterAttempt = z.infer<typeof DeadLetterAttempt>;

/** `summariseAttemptHistory`, as the route serves it. */
export const AttemptSummary = z
  .object({
    deaths: z.number().int(),
    deathsEverRecorded: z.number().int(),
    episodesMissing: z.number().int(),
    revives: z.number().int(),
    unexplained: z.number().int(),
    alwaysTheSameReason: z.boolean(),
    neverTheSameReason: z.boolean(),
    unaccountedRevivals: z.number().int(),
    latestReason: z.string().nullable(),
  })
  .passthrough();
export type AttemptSummary = z.infer<typeof AttemptSummary>;

export const AttemptHistory = z.object({
  id: Uuid,
  state: z.string(),
  summary: AttemptSummary,
  data: z.array(DeadLetterAttempt),
});
export type AttemptHistory = z.infer<typeof AttemptHistory>;

export const DeathList = z.object({ data: z.array(DeadLetterAttempt) });
export type DeathList = z.infer<typeof DeathList>;

export const erpHistory: { byId: Map<string, Remote<AttemptHistory>>; deaths: Remote<DeathList>; deathLimit: 100 | 500 } = {
  byId: new Map(),
  deaths: idle(),
  deathLimit: 100,
};

const words = (): RemoteWords => ({
  network: t("noNetworkRead"),
  forbidden: t("forAdministrators"),
  mismatch: t("mismatch"),
  // A 404 on a history is not "no such write" in a way a rep can act on: either it is not
  // theirs, or its queue row is gone and nothing attributes it to anybody any more.
  missing: t("notAttributable"),
  serverSaid: (detail) => t("serverSaid", { detail }),
});

export async function loadHistory(id: string): Promise<void> {
  await readInto(`/v1/erp-writes/${encodeURIComponent(id)}/history`, AttemptHistory, erpHistory.byId.get(id) ?? idle(), (next) => {
    erpHistory.byId.set(id, next);
  });
  render();
}

export async function loadDeaths(): Promise<void> {
  await readInto(`/v1/admin/erp-writes/deaths?limit=${String(erpHistory.deathLimit)}`, DeathList, erpHistory.deaths, (next) => {
    erpHistory.deaths = next;
  });
  render();
}

/**
 * The server's summary, as the one sentence a reader needs before deciding to retry.
 *
 * Exported for the test: the shapes are the content of this screen and their boundaries are
 * worth pinning — one death is not "the same reason every time".
 */
export function verdictOf(summary: AttemptSummary): { readonly tone: "good" | "warn" | "note"; readonly html: string } {
  const count = summary.deathsEverRecorded;
  if (count === 0) return { tone: "good", html: th("verdictNever") };
  if (count === 1) return { tone: "note", html: th("verdictOnce") };
  if (summary.alwaysTheSameReason) return { tone: "warn", html: th("verdictSame", { count }) };
  if (summary.neverTheSameReason) return { tone: "good", html: th("verdictDifferent") };
  return { tone: "warn", html: th("verdictMixed", { count }) };
}

function stateLabel(value: string): string {
  switch (value) {
    case "pending":
      return t("state_pending");
    case "in_flight":
      return t("state_in_flight");
    case "delivered":
      return t("state_delivered");
    case "dead":
      return t("state_dead");
    case "abandoned":
      return t("state_abandoned");
    default:
      return value;
  }
}

function attemptRow(a: DeadLetterAttempt): string {
  const metas = [
    `${th("diedAt", { when: formatDateTime(a.died_at) })} · ${th("dispatches", { count: a.dispatch_attempts })}`,
  ];
  if (a.is_repeat_of_previous === true) metas.push(`<span class="warn">${th("sameAsBefore")}</span>`);
  if (a.revived_at !== null && a.revived_at !== undefined) {
    metas.push(
      a.revived_by_name !== null && a.revived_by_name !== undefined
        ? th("revivedBy", { when: formatDateTime(a.revived_at), name: a.revived_by_name })
        : th("revivedAt", { when: formatDateTime(a.revived_at) }),
    );
  }
  return listItem({
    name: `${th("attemptName", { attempt: a.attempt })} — ${escapeHtml(a.reason ?? t("noReason"))}`,
    meta: metas,
  });
}

/** `/erp/writes/:id`: one write's whole death history, newest first. */
export function renderHistoryPage(id: string): string {
  const remote = erpHistory.byId.get(id) ?? idle<AttemptHistory>();
  return renderRemote(remote, words(), (h) => {
    const verdict = verdictOf(h.summary);
    const extras: string[] = [];
    if (h.summary.episodesMissing > 0) extras.push(notice("note", th("trimmed", { count: h.summary.episodesMissing })));
    if (h.summary.unexplained > 0) extras.push(notice("note", th("unexplained", { count: h.summary.unexplained })));
    if (h.summary.unaccountedRevivals > 0) extras.push(notice("warn", th("unaccounted", { count: h.summary.unaccountedRevivals })));
    const first = h.data[0];
    const name = first !== undefined ? `${escapeHtml(first.entity)} ${escapeHtml(first.operation)}` : "";
    const facts = `<dl class="facts">
      <dt>${th("stateLabel")}</dt><dd>${escapeHtml(stateLabel(h.state))}</dd>
      <dt>${th("deathsLabel")}</dt><dd>${escapeHtml(String(h.summary.deathsEverRecorded))}</dd>
      <dt>${th("revivesLabel")}</dt><dd>${escapeHtml(String(h.summary.revives))}</dd>
    </dl>`;
    const retry =
      h.state === "dead"
        ? `<div class="actions">${button({ label: th("tryAgain"), data: { historyRetry: h.id }, disabled: !state.online })}</div>`
        : "";
    // Newest first: the latest reason is the one a reader acts on.
    const attempts = [...h.data].sort((a, b) => b.attempt - a.attempt);
    return `${section({
      ...(name !== "" ? { heading: name } : {}),
      body: `${notice(verdict.tone, verdict.html)}${facts}${extras.join("")}${retry}`,
    })}${section({
      heading: th("historyHeading", { count: h.summary.deaths }),
      body: attempts.length === 0 ? emptyState(th("verdictNever")) : list(attempts.map(attemptRow)),
    })}`;
  });
}

/** `/erp/deaths`: every recent refusal in the tenant, orphans included. Administrator only. */
export function renderDeathsPage(): string {
  const count = valueOf(erpHistory.deaths)?.data.length ?? 0;
  const controls = `<div class="actions">
    ${button({ label: th("show100"), data: { deathLimit: "100" }, variant: erpHistory.deathLimit === 100 ? "primary" : "secondary" })}
    ${button({ label: th("show500"), data: { deathLimit: "500" }, variant: erpHistory.deathLimit === 500 ? "primary" : "secondary" })}
    ${button({ label: th("refresh"), id: "deaths-refresh", variant: "secondary", disabled: !state.online })}
  </div>`;
  return section({
    heading: th("deathsHeading", { count }),
    body: `${controls}${renderRemote(erpHistory.deaths, words(), (d) =>
      d.data.length === 0
        ? notice("good", th("deathsEmpty"))
        : list(
            d.data.map((a) =>
              listItem({
                name: `${escapeHtml(a.entity)} ${escapeHtml(a.operation)} — ${escapeHtml(a.reason ?? t("noReason"))}`,
                meta: [
                  `${th("attemptName", { attempt: a.attempt })} · ${th("diedAt", { when: formatDateTime(a.died_at) })}`,
                  ...(a.is_repeat_of_previous === true ? [`<span class="warn">${th("sameAsBefore")}</span>`] : []),
                  ...(a.revived_at !== null && a.revived_at !== undefined
                    ? [
                        a.revived_by_name !== null && a.revived_by_name !== undefined
                          ? th("revivedBy", { when: formatDateTime(a.revived_at), name: a.revived_by_name })
                          : th("revivedAt", { when: formatDateTime(a.revived_at) }),
                      ]
                    : []),
                ],
                actions: `<a class="button secondary" href="${href("/erp/writes/:id", { id: a.outbox_id })}">${th("why")}</a>`,
              }),
            ),
          ),
    )}${notice("note", th("deathsNote"))}`,
  });
}

export function wireHistory(root: HTMLElement): void {
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-history-retry]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["historyRetry"];
      if (id !== undefined) void retryFromHistory(id);
    });
  }
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-death-limit]")) {
    b.addEventListener("click", () => {
      erpHistory.deathLimit = b.dataset["deathLimit"] === "500" ? 500 : 100;
      void loadDeaths();
    });
  }
  root.querySelector<HTMLButtonElement>("#deaths-refresh")?.addEventListener("click", () => void loadDeaths());
}

/** Retry from the history screen, then re-read it: the state line is what changes. */
async function retryFromHistory(id: string): Promise<void> {
  const outcome = await send("POST", `/v1/erp-writes/${encodeURIComponent(id)}/retry`, {});
  if (outcome.kind === "ok") {
    state.failedErpWrites = state.failedErpWrites.filter((w) => w.id !== id);
    say("good", t("queuedAgain"));
    await loadHistory(id);
    return;
  }
  say(outcome.kind === "network" ? "warn" : "error", outcome.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: outcome.detail }));
  render();
}

/** Test seam. */
export function resetErpHistoryForTest(): void {
  erpHistory.byId.clear();
  erpHistory.deaths = idle();
  erpHistory.deathLimit = 100;
}
