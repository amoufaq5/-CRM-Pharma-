import { state } from "./state.js";

/**
 * Which administrative screens this person may see, from `GET /v1/me/roles` (0023).
 *
 * A screen hidden by this is hidden as a CONVENIENCE: the server refuses every administrative
 * write and most reads without the role, so nothing here is a gate. What it decides is whether a
 * rep's app shows them a menu of forms that would all answer 403 — which is worse than not
 * showing them, because it teaches the reader to distrust the screen.
 *
 * Empty roles until the reference refresh has asked, so a device that has not asked shows less,
 * never more.
 */
export type AdminRole = "administrator" | "compliance";

export function holds(role: AdminRole): boolean {
  return state.roles.includes(role);
}

export function isAdministrator(): boolean {
  return holds("administrator");
}

/** Either grant: somebody with some part of the tenant's configuration to look after. */
export function holdsAnyAdminRole(): boolean {
  return holds("administrator") || holds("compliance");
}
