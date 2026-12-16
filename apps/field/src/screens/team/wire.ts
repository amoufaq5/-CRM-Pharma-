import { FailedErpWrite, Uuid } from "@crm/client";
import { z } from "zod";

/**
 * The shapes this area reads. Kept beside the area rather than in `@crm/client` because only
 * the team screens read them and nothing queues them: these are reads a manager makes with a
 * network, validated so a captive portal's login page cannot read as an empty team.
 */

/** A row of `GET /v1/team`: one rep the caller supervises, through the territory hierarchy. */
export const TeamMember = z
  .object({
    rep_profile_id: Uuid,
    display_name: z.string(),
    employee_number: z.string(),
    status: z.string(),
    territory_codes: z.array(z.string()).nullish(),
  })
  .passthrough();
export type TeamMember = z.infer<typeof TeamMember>;

export const TeamRoster = z.object({ data: z.array(TeamMember) });
export type TeamRoster = z.infer<typeof TeamRoster>;

/**
 * A row of `GET /v1/team/erp-writes/failed`: the rep-facing failed write, plus WHOSE it is —
 * the team route carries the rep, which the rep's own list has no need for.
 */
export const TeamFailedWrite = FailedErpWrite.extend({
  rep_profile_id: Uuid.nullable(),
  display_name: z.string().nullable(),
});
export type TeamFailedWrite = z.infer<typeof TeamFailedWrite>;

export const TeamFailedWriteList = z.object({ data: z.array(TeamFailedWrite) });
export type TeamFailedWriteList = z.infer<typeof TeamFailedWriteList>;
