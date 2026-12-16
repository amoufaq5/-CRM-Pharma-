import { idle, readInto, throttled, valueOf, type Remote } from "../../app/remote.js";
import { state } from "../../app/state.js";
import { render } from "../../shell/render.js";
import { TeamFailedWriteList, TeamRoster, type TeamMember } from "./wire.js";

/**
 * The team area's own state (the contributor guide's rule: not in `app/state.ts`).
 *
 * The ROSTER decides whether this person is a manager at all. There is no "manager" role: a
 * manager is somebody a territory hierarchy puts reps under (0013), and `GET /v1/team` answers
 * that with a list — empty for a rep, which is a fact about the hierarchy, not a refusal. So the
 * team screens appear when that list has somebody on it, and not before it has been asked.
 */
export const team: {
  roster: Remote<TeamRoster>;
  failed: Remote<TeamFailedWriteList>;
} = {
  roster: idle(),
  failed: idle(),
};

/** How often the roster is re-asked in the background. A team changes over weeks, not minutes. */
export const ROSTER_REFRESH_MS = 5 * 60_000;

export function rosterMembers(): readonly TeamMember[] {
  return valueOf(team.roster)?.data ?? [];
}

/** True once the server has said this person supervises somebody. Unknown reads as no. */
export function isManager(): boolean {
  return rosterMembers().length > 0;
}

export function memberById(id: string): TeamMember | undefined {
  return rosterMembers().find((m) => m.rep_profile_id === id);
}

export async function loadRoster(): Promise<void> {
  await readInto("/v1/team", TeamRoster, team.roster, (next) => {
    team.roster = next;
  });
  // Rendered after the answer whatever it was: a rep who turns out to be a manager gets the
  // team on the home screen and in the menu, and the first render happened before anybody knew.
  render();
}

export async function loadTeamFailed(): Promise<void> {
  await readInto("/v1/team/erp-writes/failed", TeamFailedWriteList, team.failed, (next) => {
    team.failed = next;
    render();
  });
}

/**
 * Asked from a wire on every signed-in render, and cheap: at most once per `ROSTER_REFRESH_MS`,
 * never while offline, never before somebody is signed in.
 */
export function ensureRoster(now: number): void {
  if (state.phase !== "ready" || !state.online || state.session === null) return;
  throttled("team.roster", ROSTER_REFRESH_MS, now, loadRoster);
}

/** Test seam. */
export function resetTeamForTest(): void {
  team.roster = idle();
  team.failed = idle();
}
