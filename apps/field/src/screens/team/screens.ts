import { send, valueOf } from "../../app/remote.js";
import { state } from "../../app/state.js";
import { ago, formatDate } from "../../i18n/format.js";
import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { button, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { renderRemote, type RemoteWords } from "../../ui/remote-view.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { isManager, loadTeamFailed, memberById, rosterMembers, team } from "./state.js";
import { failedWriteReason } from "../erp/stock-refusal.js";
import type { TeamFailedWrite, TeamMember } from "./wire.js";

/**
 * The manager's view of their team: who is on it, and a way into each rep's work.
 *
 * WHAT THIS AREA DRAWS AND WHAT IT ONLY LINKS TO. A rep's visits and the stock they carry are
 * screens of their own areas (visits, samples), registered there at `/team/reps/:id/visits` and
 * `/team/samples/ledger/:repId`; this area links by path and registers neither (links.test.ts
 * proves both paths are routes once every area is registered). The failed ERP writes
 * are drawn here, because `GET /v1/team/erp-writes/failed` is the team's own route and the
 * retry is the manager's act.
 */

const words = (): RemoteWords => ({
  network: t("noNetwork"),
  forbidden: t("notAllowed"),
  mismatch: t("mismatch"),
  serverSaid: (detail) => t("serverSaid", { detail }),
});

/** The routes this area links to and other areas register. One place, so a rename is one edit. */
export const TEAM_LINKS = {
  visits: "/team/reps/:id/visits",
  // The samples area's own team route for one rep's ledger; its parameter is `repId`.
  samples: "/team/samples/ledger/:repId",
} as const;

function statusChip(status: string): string {
  const tone = status === "active" ? "good" : status === "suspended" ? "warn" : "error";
  const label =
    status === "active" ? t("status_active") : status === "suspended" ? t("status_suspended") : status === "departed" ? t("status_departed") : status;
  return `<span class="chip ${tone}">${escapeHtml(label)}</span>`;
}

function territoriesOf(member: TeamMember): string {
  const codes = member.territory_codes ?? [];
  return codes.length === 0 ? th("noTerritories") : th("territories", { codes: codes.join(", ") });
}

function failedFor(repProfileId: string): readonly TeamFailedWrite[] {
  return (valueOf(team.failed)?.data ?? []).filter((w) => w.rep_profile_id === repProfileId);
}

/** One rep, as a link to their page. */
function memberRow(member: TeamMember): string {
  const failed = failedFor(member.rep_profile_id).length;
  const metas = [
    `${statusChip(member.status)}<bdi>${escapeHtml(member.employee_number)}</bdi>`,
    territoriesOf(member),
  ];
  if (failed > 0) metas.push(`<span class="error">${th("failedCount", { count: failed })}</span>`);
  return `<li><a class="menu-link grow" href="${href("/team/reps/:id", { id: member.rep_profile_id })}"><span class="name">${escapeHtml(
    member.display_name,
  )}</span>${metas.map((m) => `<span class="meta">${m}</span>`).join("")}</a></li>`;
}

/**
 * The manager's home section. ABSENT for anybody who supervises nobody — a rep's Today screen
 * stays exactly what it was — and absent until the roster has been asked, because "your team
 * (0)" is a claim about the hierarchy this device has not been told.
 */
export function renderTeamHome(): string {
  if (!isManager()) return "";
  const members = rosterMembers();
  return section({
    heading: th("homeHeading", { count: members.length }),
    body: `${list(members.map(memberRow))}<div class="actions"><a class="button secondary" href="${href("/team")}">${th(
      "homeAll",
    )}</a></div>`,
  });
}

/** `/team`: the roster, and the team's failures one tap away. */
export function renderTeamPage(now: number): string {
  const roster = renderRemote(team.roster, words(), (data) =>
    data.data.length === 0
      ? emptyState(th("rosterEmpty"))
      : `${list(data.data.map(memberRow))}${notice("note", `${th("rosterNote")} ${th("loadedAgo", { ago: ago(team.roster.status === "ok" ? team.roster.at : null, now) })}`)}`,
  );
  const failedCount = valueOf(team.failed)?.data.length ?? 0;
  const failures =
    isManager() && failedCount > 0
      ? section({
          heading: th("teamErpHeading", { count: failedCount }),
          body: `<div class="actions"><a class="button secondary" href="${href("/team/erp-writes")}">${th("allTeamErp")}</a></div>`,
        })
      : "";
  return `${section({
    heading: th("rosterHeading", { count: rosterMembers().length }),
    body: `${roster}<div class="actions">${button({ label: th("refresh"), id: "team-refresh", variant: "secondary", disabled: !state.online })}</div>`,
  })}${failures}`;
}

/** A failed write, with the two things a manager can do about it: read why, and try again. */
function failedRow(write: TeamFailedWrite, showWho: boolean): string {
  const metas: string[] = [];
  if (showWho) metas.push(escapeHtml(write.display_name ?? "—"));
  metas.push(
    `${failedWriteReason(write)} · ${th("attempts", { count: write.attempts })}${
      write.revive_count > 0 ? ` · ${th("retried", { count: write.revive_count })}` : ""
    }${write.dead_at !== null ? ` · ${th("died", { date: formatDate(write.dead_at) })}` : ""}`,
  );
  return listItem({
    name: `${escapeHtml(write.entity)} ${escapeHtml(write.operation)}`,
    meta: metas,
    metaTone: "",
    actions: `<a class="button secondary" href="${href("/erp/writes/:id", { id: write.id })}">${th("why")}</a>${button({
      label: th("tryAgain"),
      data: { teamRetry: write.id },
      disabled: !state.online,
    })}`,
  });
}

/** `/team/reps/:id`: one rep, their work, and what the ERP refused of it. */
export function renderRepPage(repProfileId: string): string {
  const member = memberById(repProfileId);
  if (member === undefined) {
    return team.roster.status === "ok" || team.roster.status === "failed"
      ? section({ body: notice("note", th("repUnknown")) })
      : section({ body: notice("note", th("loadingTeam")) });
  }
  const facts = `<dl class="facts">
    <dt>${th("employeeNumber")}</dt><dd><bdi>${escapeHtml(member.employee_number)}</bdi></dd>
    <dt>${th("status")}</dt><dd>${statusChip(member.status)}</dd>
    <dt>${th("territoriesLabel")}</dt><dd>${
      (member.territory_codes ?? []).length === 0 ? th("noTerritories") : `<bdi>${escapeHtml((member.territory_codes ?? []).join(", "))}</bdi>`
    }</dd>
  </dl>`;
  const links = list([
    `<li><a class="menu-link grow" href="${href(TEAM_LINKS.visits, { id: repProfileId })}"><span class="name">${th(
      "visits",
    )}</span><span class="meta">${th("visitsDescription")}</span></a></li>`,
    `<li><a class="menu-link grow" href="${href(TEAM_LINKS.samples, { repId: repProfileId })}"><span class="name">${th(
      "samples",
    )}</span><span class="meta">${th("samplesDescription")}</span></a></li>`,
  ]);
  const erp = renderRemote(team.failed, words(), () => {
    const mine = failedFor(repProfileId);
    return mine.length === 0
      ? notice("good", th("erpNone"))
      : `${list(mine.map((w) => failedRow(w, false)))}${notice("note", th("erpNote"))}`;
  });
  return `${section({ heading: escapeHtml(member.display_name), body: facts })}${section({
    heading: th("whereNext"),
    body: links,
  })}${section({ heading: th("erpHeading", { count: failedFor(repProfileId).length }), body: erp })}`;
}

/** `/team/erp-writes`: every failure across the team, newest first, each naming whose it is. */
export function renderTeamErpPage(): string {
  return section({
    heading: th("teamErpHeading", { count: valueOf(team.failed)?.data.length ?? 0 }),
    body: renderRemote(team.failed, words(), (data) =>
      data.data.length === 0
        ? notice("good", th("teamErpNone"))
        : `${list(data.data.map((w) => failedRow(w, true)))}${notice("note", th("erpNote"))}${
            state.online ? "" : notice("warn", th("needsNetwork"))
          }`,
    ),
  });
}

export function wireTeam(root: HTMLElement): void {
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-team-retry]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["teamRetry"];
      if (id !== undefined) void retry(id);
    });
  }
}

/**
 * A manager re-queueing one of their rep's failed writes.
 *
 * The same route a rep uses for their own (`POST /v1/erp-writes/:id/retry`), which authorises a
 * supervisor too. The row leaves the list at once, for the reason the rep's screen gives: it is
 * queued now, and a row still listed as failed invites a second press that answers "no longer
 * dead". The list is then re-read, so a write that died again straight away comes back with its
 * new reason rather than staying hidden.
 */
async function retry(id: string): Promise<void> {
  const outcome = await send("POST", `/v1/erp-writes/${encodeURIComponent(id)}/retry`, {});
  if (outcome.kind === "ok") {
    const current = valueOf(team.failed);
    if (current !== null) team.failed = { status: "ok", data: { data: current.data.filter((w) => w.id !== id) }, at: Date.now() };
    say("good", t("queuedAgain"));
    render();
    await loadTeamFailed();
    return;
  }
  say(outcome.kind === "network" ? "warn" : "error", outcome.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: outcome.detail }));
  render();
}
