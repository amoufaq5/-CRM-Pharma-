import { translateAttributionError } from "@crm/db";
import type { PoolClient } from "pg";

import { OverlappingAssignmentError, assertDate, assertRange, translatePgError } from "./errors.js";
import {
  OrganisationNotFoundError,
  OrganisationRefusalError,
  translateOrganisationError,
} from "./organisation-errors.js";
import { orderNodes, parseOrganisationCsv, type ImportProblem, type ImportRow } from "./organisation-import.js";

/**
 * The sales organisation as the people who run it see it (0130–0133, docs/ADR-0012).
 *
 * Every function here is a thin, typed statement over rules the database holds: the dated tree,
 * the closure, the sales line per tree, the four-eyes on managers and on moving or closing a
 * staffed node. Nothing here decides whether a change needs a second person; `needsApproval`
 * ASKS the same functions the triggers ask, so a route can propose instead of attempting a write
 * it knows will be refused — and the trigger refuses it anyway if the two ever disagree.
 */

/**
 * Translates every refusal this module can meet: 0131–0133's by prefix, then 0061/0062's
 * attribution and four-eyes refusals, then 0011's overlap and cycle.
 */
function translate(err: unknown, subject: string, from: string): Error {
  const organisational = translateOrganisationError(err);
  if (organisational !== err) return organisational as Error;
  const attributed = translateAttributionError(err);
  if (attributed !== err) return attributed as Error;
  return translatePgError(err, subject, from);
}

export const DEFAULT_LEVEL_NAMES = {
  en: ["Region", "District", "Territory"],
  ar: ["الإقليم", "القطاع", "المنطقة البيعية"],
} as const;

export interface OrganisationLevels {
  readonly en: readonly string[];
  readonly ar: readonly string[];
  /** False while the tenant has never named its own levels and is seeing the defaults. */
  readonly named: boolean;
}

export interface OrgPerson {
  readonly assignmentId: string;
  readonly repProfileId: string;
  readonly displayName: string;
  readonly employeeNumber: string;
  readonly role: "primary" | "secondary" | "manager";
  readonly validFrom: string;
  readonly validTo: string | null;
}

export interface OrgNode {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly parentId: string | null;
  /** 0 for a root. The level's name is `levels[min(depth, levels.length - 1)]`. */
  readonly depth: number;
  readonly salesLineId: string | null;
  readonly closedOn: string | null;
  readonly managers: readonly OrgPerson[];
  readonly primaryReps: number;
  readonly secondaryReps: number;
  /** Distinct reps (primary or secondary) in this node and everything beneath it on the date. */
  readonly headcount: number;
  /** Accounts placed directly on this node on the date. */
  readonly accounts: number;
  /** Moves dated after the date asked about, so a screen can say "moves under X on 1 July". */
  readonly scheduledMoves: readonly { readonly toParentId: string | null; readonly effectiveFrom: string }[];
}

export interface OrganisationTree {
  readonly on: string;
  readonly levels: OrganisationLevels;
  readonly nodes: readonly OrgNode[];
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function organisationLevels(tx: PoolClient, tenantId: string): Promise<OrganisationLevels> {
  const { rows } = await tx.query<{ en: string[]; ar: string[] }>(
    "SELECT level_names_en AS en, level_names_ar AS ar FROM crm.organisation_settings WHERE tenant_id = $1",
    [tenantId],
  );
  const row = rows[0];
  if (row === undefined) return { en: DEFAULT_LEVEL_NAMES.en, ar: DEFAULT_LEVEL_NAMES.ar, named: false };
  return { en: row.en, ar: row.ar, named: true };
}

export async function setOrganisationLevels(
  tx: PoolClient,
  tenantId: string,
  input: { readonly en: readonly string[]; readonly ar: readonly string[] },
): Promise<OrganisationLevels> {
  try {
    await tx.query(
      `INSERT INTO crm.organisation_settings (tenant_id, level_names_en, level_names_ar)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id) DO UPDATE
         SET level_names_en = EXCLUDED.level_names_en, level_names_ar = EXCLUDED.level_names_ar`,
      [tenantId, [...input.en], [...input.ar]],
    );
  } catch (err) {
    throw translate(err, "organisation levels", "");
  }
  return organisationLevels(tx, tenantId);
}

/**
 * The tree on a date, with who manages each node and how many people sit beneath it.
 *
 * Three queries and the rest in TypeScript, because depth and the subtree headcount are walks
 * over a few hundred nodes at most: one recursive SQL per node would be the same answer slower.
 */
export async function organisationTree(tx: PoolClient, tenantId: string, on?: string): Promise<OrganisationTree> {
  const date = on ?? today();
  assertDate("on", date);
  const levels = await organisationLevels(tx, tenantId);
  const { rows: nodes } = await tx.query<{
    id: string;
    code: string;
    name: string;
    parent_id: string | null;
    sales_line_id: string | null;
    closed_on: string | null;
  }>(
    `SELECT t.id, t.code, t.name, p.parent_id, t.sales_line_id, t.closed_on::text
       FROM crm.territory t
       JOIN crm.territory_parent_on($2::date) p ON p.territory_id = t.id
      WHERE t.tenant_id = $1
      ORDER BY t.code`,
    [tenantId, date],
  );
  const { rows: people } = await tx.query<{
    id: string;
    territory_id: string;
    rep_profile_id: string;
    display_name: string;
    employee_number: string;
    role: "primary" | "secondary" | "manager";
    valid_from: string;
    valid_to: string | null;
  }>(
    `SELECT ta.id, ta.territory_id, ta.rep_profile_id, rp.display_name, rp.employee_number, ta.role,
            ta.valid_from::text, ta.valid_to::text
       FROM crm.territory_assignment ta
       JOIN crm.rep_profile rp ON rp.id = ta.rep_profile_id
      WHERE ta.tenant_id = $1 AND ta.valid_from <= $2::date AND (ta.valid_to IS NULL OR ta.valid_to > $2::date)
      ORDER BY rp.display_name`,
    [tenantId, date],
  );
  const { rows: accounts } = await tx.query<{ territory_id: string; n: number }>(
    `SELECT territory_id, count(*)::int AS n FROM crm.account_assignment
      WHERE tenant_id = $1 AND valid_from <= $2::date AND (valid_to IS NULL OR valid_to > $2::date)
      GROUP BY territory_id`,
    [tenantId, date],
  );
  const { rows: moves } = await tx.query<{ territory_id: string; to_parent_id: string | null; effective_from: string }>(
    `SELECT territory_id, to_parent_id, effective_from::text FROM crm.territory_move
      WHERE tenant_id = $1 AND effective_from > $2::date ORDER BY effective_from`,
    [tenantId, date],
  );

  const parentOf = new Map(nodes.map((n) => [n.id, n.parent_id]));
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    if (n.parent_id === null) continue;
    const list = children.get(n.parent_id) ?? [];
    list.push(n.id);
    children.set(n.parent_id, list);
  }
  const depthOf = (id: string): number => {
    let depth = 0;
    let at = parentOf.get(id) ?? null;
    // Bounded like the database's walks (0011): the triggers refuse a cycle, so this is defence.
    while (at !== null && depth < 64) {
      depth += 1;
      at = parentOf.get(at) ?? null;
    }
    return depth;
  };
  const repsAt = new Map<string, Set<string>>();
  for (const p of people) {
    if (p.role === "manager") continue;
    const set = repsAt.get(p.territory_id) ?? new Set<string>();
    set.add(p.rep_profile_id);
    repsAt.set(p.territory_id, set);
  }
  const subtreeReps = (id: string, seen: Set<string>, guard: Set<string>): void => {
    if (guard.has(id)) return;
    guard.add(id);
    for (const r of repsAt.get(id) ?? []) seen.add(r);
    for (const c of children.get(id) ?? []) subtreeReps(c, seen, guard);
  };
  const accountsAt = new Map(accounts.map((a) => [a.territory_id, a.n]));

  return {
    on: date,
    levels,
    nodes: nodes.map((n) => {
      const here = people.filter((p) => p.territory_id === n.id);
      const head = new Set<string>();
      subtreeReps(n.id, head, new Set());
      return {
        id: n.id,
        code: n.code,
        name: n.name,
        parentId: n.parent_id,
        depth: depthOf(n.id),
        salesLineId: n.sales_line_id,
        closedOn: n.closed_on,
        managers: here
          .filter((p) => p.role === "manager")
          .map((p) => ({
            assignmentId: p.id,
            repProfileId: p.rep_profile_id,
            displayName: p.display_name,
            employeeNumber: p.employee_number,
            role: p.role,
            validFrom: p.valid_from,
            validTo: p.valid_to,
          })),
        primaryReps: here.filter((p) => p.role === "primary").length,
        secondaryReps: here.filter((p) => p.role === "secondary").length,
        headcount: head.size,
        accounts: accountsAt.get(n.id) ?? 0,
        scheduledMoves: moves
          .filter((m) => m.territory_id === n.id)
          .map((m) => ({ toParentId: m.to_parent_id, effectiveFrom: m.effective_from })),
      };
    }),
  };
}

export interface NodeDetail {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly salesLineId: string | null;
  readonly closedOn: string | null;
  /** Every rep and manager assignment, past, current and future, newest first. */
  readonly assignments: readonly OrgPerson[];
  readonly accounts: readonly {
    readonly id: string;
    readonly erpAccountId: string;
    readonly name: string | null;
    readonly validFrom: string;
    readonly validTo: string | null;
  }[];
  readonly moves: readonly {
    readonly id: string;
    readonly fromParentId: string | null;
    readonly toParentId: string | null;
    readonly effectiveFrom: string;
  }[];
  /** Who changed this node, its assignments and its moves, and why — from the configuration log. */
  readonly history: readonly {
    readonly tableName: string;
    readonly action: string;
    readonly changedBy: string;
    readonly changedByName: string;
    readonly changedAt: string;
    readonly reason: string;
    readonly changedColumns: readonly string[];
    readonly proposalId: string | null;
  }[];
}

export async function nodeDetail(tx: PoolClient, tenantId: string, territoryId: string): Promise<NodeDetail> {
  const { rows } = await tx.query<{
    id: string;
    code: string;
    name: string;
    parent_id: string | null;
    sales_line_id: string | null;
    closed_on: string | null;
  }>(
    `SELECT t.id, t.code, t.name, p.parent_id, t.sales_line_id, t.closed_on::text
       FROM crm.territory t JOIN crm.territory_parent_on(CURRENT_DATE) p ON p.territory_id = t.id
      WHERE t.tenant_id = $1 AND t.id = $2`,
    [tenantId, territoryId],
  );
  const node = rows[0];
  if (node === undefined) throw new OrganisationNotFoundError(`no territory ${territoryId} in this tenant`);

  const { rows: assignments } = await tx.query<{
    id: string;
    rep_profile_id: string;
    display_name: string;
    employee_number: string;
    role: "primary" | "secondary" | "manager";
    valid_from: string;
    valid_to: string | null;
  }>(
    `SELECT ta.id, ta.rep_profile_id, rp.display_name, rp.employee_number, ta.role,
            ta.valid_from::text, ta.valid_to::text
       FROM crm.territory_assignment ta JOIN crm.rep_profile rp ON rp.id = ta.rep_profile_id
      WHERE ta.tenant_id = $1 AND ta.territory_id = $2
      ORDER BY ta.valid_from DESC, rp.display_name LIMIT 500`,
    [tenantId, territoryId],
  );
  const { rows: accounts } = await tx.query<{
    id: string;
    erp_account_id: string;
    name: string | null;
    valid_from: string;
    valid_to: string | null;
  }>(
    `SELECT aa.id, aa.erp_account_id, s.name, aa.valid_from::text, aa.valid_to::text
       FROM crm.account_assignment aa
       LEFT JOIN crm.account_snapshot s ON s.tenant_id = aa.tenant_id AND s.erp_account_id = aa.erp_account_id
      WHERE aa.tenant_id = $1 AND aa.territory_id = $2 AND (aa.valid_to IS NULL OR aa.valid_to > CURRENT_DATE)
      ORDER BY coalesce(s.name, aa.erp_account_id) LIMIT 1000`,
    [tenantId, territoryId],
  );
  const { rows: moves } = await tx.query<{
    id: string;
    from_parent_id: string | null;
    to_parent_id: string | null;
    effective_from: string;
  }>(
    `SELECT id, from_parent_id, to_parent_id, effective_from::text FROM crm.territory_move
      WHERE tenant_id = $1 AND territory_id = $2 ORDER BY effective_from`,
    [tenantId, territoryId],
  );
  const { rows: history } = await tx.query<{
    table_name: string;
    action: string;
    changed_by: string;
    changed_by_name: string;
    changed_at: Date;
    reason: string;
    changed_columns: string[];
    proposal_id: string | null;
  }>(
    `SELECT c.table_name, c.action, c.changed_by::text, rp.display_name AS changed_by_name, c.changed_at,
            c.reason, c.changed_columns, c.proposal_id::text
       FROM crm.config_change c JOIN crm.rep_profile rp ON rp.id = c.changed_by
      WHERE c.tenant_id = $1
        AND c.table_name IN ('territory', 'territory_move', 'territory_assignment', 'account_assignment')
        AND (c.row_key ->> 'id' = $2::text OR c.after ->> 'territory_id' = $2::text)
      ORDER BY c.changed_at DESC LIMIT 100`,
    [tenantId, territoryId],
  );
  return {
    id: node.id,
    code: node.code,
    name: node.name,
    parentId: node.parent_id,
    salesLineId: node.sales_line_id,
    closedOn: node.closed_on,
    assignments: assignments.map((a) => ({
      assignmentId: a.id,
      repProfileId: a.rep_profile_id,
      displayName: a.display_name,
      employeeNumber: a.employee_number,
      role: a.role,
      validFrom: a.valid_from,
      validTo: a.valid_to,
    })),
    accounts: accounts.map((a) => ({
      id: a.id,
      erpAccountId: a.erp_account_id,
      name: a.name,
      validFrom: a.valid_from,
      validTo: a.valid_to,
    })),
    moves: moves.map((m) => ({
      id: m.id,
      fromParentId: m.from_parent_id,
      toParentId: m.to_parent_id,
      effectiveFrom: m.effective_from,
    })),
    history: history.map((h) => ({
      tableName: h.table_name,
      action: h.action,
      changedBy: h.changed_by,
      changedByName: h.changed_by_name,
      changedAt: h.changed_at.toISOString(),
      reason: h.reason,
      changedColumns: h.changed_columns,
      proposalId: h.proposal_id,
    })),
  };
}

// ---------------------------------------------------------------------------
// Would this need a second person? The same two questions the triggers ask (0133).
// ---------------------------------------------------------------------------

export async function organisationBootstrapping(tx: PoolClient, tenantId: string): Promise<boolean> {
  const { rows } = await tx.query<{ b: boolean }>("SELECT crm.organisation_bootstrapping($1) AS b", [tenantId]);
  return rows[0]?.b ?? false;
}

export async function nodeStaffed(tx: PoolClient, territoryId: string, from: string): Promise<boolean> {
  const { rows } = await tx.query<{ s: boolean }>("SELECT crm.organisation_node_staffed($1, $2::date) AS s", [
    territoryId,
    from,
  ]);
  return rows[0]?.s ?? false;
}

/**
 * The approved proposal an act is about to spend, checked and stamped first.
 *
 * Called by the approve path before it performs the act, so the act's own writes pass the guard
 * whatever the state of the tree has become since the proposal was made — and so the proposal is
 * spent even if, by then, the act would not have needed it.
 */
export async function spendOrganisationProposal(
  tx: PoolClient,
  tableName: string,
  rowKey: Readonly<Record<string, unknown>>,
  changes: Readonly<Record<string, unknown>>,
): Promise<string> {
  const { rows } = await tx.query<{ id: string | null }>(
    "SELECT crm.require_four_eyes($1, $2::jsonb, $3::jsonb)::text AS id",
    [tableName, JSON.stringify(rowKey), JSON.stringify(changes)],
  );
  const id = rows[0]?.id ?? null;
  if (id === null) {
    throw new OrganisationRefusalError(
      "organisation-unattributed",
      `organisation-unattributed: no approved proposal for crm.${tableName} is named by this transaction`,
    );
  }
  await tx.query("SELECT set_config('app.organisation_authorised', $1, true)", [id]);
  return id;
}

export async function clearOrganisationAuthority(tx: PoolClient): Promise<void> {
  await tx.query("SELECT set_config('app.organisation_authorised', '', true)");
}

// ---------------------------------------------------------------------------
// Nodes.
// ---------------------------------------------------------------------------

export interface CreatedNode {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly salesLineId: string | null;
}

export async function createNode(
  tx: PoolClient,
  tenantId: string,
  input: { readonly code: string; readonly name: string; readonly parentId?: string | null; readonly salesLineId?: string | null },
): Promise<CreatedNode> {
  try {
    const { rows } = await tx.query<{ id: string; code: string; name: string; parent_id: string | null; sales_line_id: string | null }>(
      `INSERT INTO crm.territory (tenant_id, code, name, parent_id, sales_line_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, code, name, parent_id, sales_line_id`,
      [tenantId, input.code, input.name, input.parentId ?? null, input.salesLineId ?? null],
    );
    const r = rows[0]!;
    return { id: r.id, code: r.code, name: r.name, parentId: r.parent_id, salesLineId: r.sales_line_id };
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    if (e.code === "23505" && e.constraint === "territory_tenant_id_code_key") {
      throw new OrganisationRefusalError("territory-code-taken", `territory-code-taken: a territory with code ${input.code} already exists`);
    }
    if (e.code === "23503") throw new OrganisationNotFoundError(`the parent territory or sales line named does not exist in this tenant`);
    throw translate(err, `territory ${input.code}`, "");
  }
}

export async function renameNode(
  tx: PoolClient,
  tenantId: string,
  territoryId: string,
  input: { readonly name?: string; readonly code?: string },
): Promise<CreatedNode> {
  try {
    const { rows } = await tx.query<{ id: string; code: string; name: string; parent_id: string | null; sales_line_id: string | null }>(
      `UPDATE crm.territory SET name = COALESCE($3, name), code = COALESCE($4, code), updated_at = now()
        WHERE tenant_id = $1 AND id = $2
        RETURNING id, code, name, parent_id, sales_line_id`,
      [tenantId, territoryId, input.name ?? null, input.code ?? null],
    );
    const r = rows[0];
    if (r === undefined) throw new OrganisationNotFoundError(`no territory ${territoryId} in this tenant`);
    return { id: r.id, code: r.code, name: r.name, parentId: r.parent_id, salesLineId: r.sales_line_id };
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    if (e.code === "23505" && e.constraint === "territory_tenant_id_code_key") {
      throw new OrganisationRefusalError("territory-code-taken", `territory-code-taken: a territory with code ${input.code ?? ""} already exists`);
    }
    throw translate(err, `territory ${territoryId}`, "");
  }
}

export interface MoveRecord {
  readonly id: string;
  readonly territoryId: string;
  readonly fromParentId: string | null;
  readonly toParentId: string | null;
  readonly effectiveFrom: string;
}

/** Moves a node under another parent from a date. Refuses a cycle on that date or any later one. */
export async function moveNode(
  tx: PoolClient,
  tenantId: string,
  input: { readonly territoryId: string; readonly toParentId: string | null; readonly effectiveFrom: string },
): Promise<MoveRecord> {
  assertDate("effectiveFrom", input.effectiveFrom);
  try {
    const { rows } = await tx.query<{
      id: string;
      territory_id: string;
      from_parent_id: string | null;
      to_parent_id: string | null;
      effective_from: string;
    }>(
      `INSERT INTO crm.territory_move (tenant_id, territory_id, to_parent_id, effective_from)
       VALUES ($1, $2, $3, $4)
       RETURNING id, territory_id, from_parent_id, to_parent_id, effective_from::text`,
      [tenantId, input.territoryId, input.toParentId, input.effectiveFrom],
    );
    const r = rows[0]!;
    return {
      id: r.id,
      territoryId: r.territory_id,
      fromParentId: r.from_parent_id,
      toParentId: r.to_parent_id,
      effectiveFrom: r.effective_from,
    };
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    if (e.code === "23505" && e.constraint === "territory_move_once_a_day") {
      throw new OrganisationRefusalError(
        "territory-move-same-day",
        `territory-move-same-day: territory ${input.territoryId} already moves on ${input.effectiveFrom}; one move per day`,
      );
    }
    if (e.code === "23503") throw new OrganisationNotFoundError(`the territory or new parent named does not exist in this tenant`);
    throw translate(err, `territory ${input.territoryId}`, input.effectiveFrom);
  }
}

export interface ClosureResult {
  readonly territoryId: string;
  readonly closedOn: string;
  readonly movedTo: string | null;
  readonly assignmentsMoved: number;
  readonly accountsMoved: number;
  readonly childrenMoved: number;
  readonly proposalId: string | null;
}

export async function closeNode(
  tx: PoolClient,
  input: { readonly territoryId: string; readonly closedOn: string; readonly moveTo?: string | null },
): Promise<ClosureResult> {
  assertDate("closedOn", input.closedOn);
  try {
    const { rows } = await tx.query<{ r: ClosureResult }>(
      "SELECT crm.organisation_close_node($1, $2::date, $3) AS r",
      [input.territoryId, input.closedOn, input.moveTo ?? null],
    );
    return rows[0]!.r;
  } catch (err) {
    throw translate(err, `territory ${input.territoryId}`, input.closedOn);
  }
}

// ---------------------------------------------------------------------------
// People and accounts.
// ---------------------------------------------------------------------------

export interface PlacedRep {
  readonly id: string;
  readonly territoryId: string;
  readonly repProfileId: string;
  readonly role: "primary" | "secondary" | "manager";
  readonly validFrom: string;
  readonly validTo: string | null;
}

export async function placeRep(
  tx: PoolClient,
  tenantId: string,
  input: {
    readonly territoryId: string;
    readonly repProfileId: string;
    readonly role: "primary" | "secondary" | "manager";
    readonly validFrom: string;
    readonly validTo?: string | null;
  },
): Promise<PlacedRep> {
  assertRange(input.validFrom, input.validTo ?? null);
  // Asked BEFORE the insert, though the exclusion constraint answers it too: the four-eyes guard
  // is a BEFORE trigger and fires first, so without this an overlapping manager would be sent for
  // approval and only refused when somebody approved it.
  const { rows: overlapping } = await tx.query(
    `SELECT 1 FROM crm.territory_assignment
      WHERE tenant_id = $1 AND territory_id = $2 AND rep_profile_id = $3 AND role = $4
        AND daterange(valid_from, valid_to, '[)') && daterange($5::date, $6::date, '[)')`,
    [tenantId, input.territoryId, input.repProfileId, input.role, input.validFrom, input.validTo ?? null],
  );
  if (overlapping.length > 0) {
    throw new OverlappingAssignmentError(`rep ${input.repProfileId} as ${input.role} on territory ${input.territoryId}`, input.validFrom);
  }
  try {
    const { rows } = await tx.query<{
      id: string;
      territory_id: string;
      rep_profile_id: string;
      role: "primary" | "secondary" | "manager";
      valid_from: string;
      valid_to: string | null;
    }>(
      `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from, valid_to)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, territory_id, rep_profile_id, role, valid_from::text, valid_to::text`,
      [tenantId, input.territoryId, input.repProfileId, input.role, input.validFrom, input.validTo ?? null],
    );
    const r = rows[0]!;
    return {
      id: r.id,
      territoryId: r.territory_id,
      repProfileId: r.rep_profile_id,
      role: r.role,
      validFrom: r.valid_from,
      validTo: r.valid_to,
    };
  } catch (err) {
    const e = err as { code?: string };
    if (e.code === "23503") throw new OrganisationNotFoundError("the territory or rep named does not exist in this tenant");
    throw translate(err, `rep ${input.repProfileId} on territory ${input.territoryId}`, input.validFrom);
  }
}

/**
 * Ends an assignment on a date (exclusive: the last day covered is the day before).
 *
 * Narrowing a manager's range takes nobody's approval — the rule is about granting oversight,
 * not ending it — and an end that does not fall inside the range is refused rather than ignored.
 */
export async function endAssignment(
  tx: PoolClient,
  tenantId: string,
  input: { readonly assignmentId: string; readonly endOn: string },
): Promise<PlacedRep> {
  assertDate("endOn", input.endOn);
  try {
    const { rows } = await tx.query<{
      id: string;
      territory_id: string;
      rep_profile_id: string;
      role: "primary" | "secondary" | "manager";
      valid_from: string;
      valid_to: string | null;
    }>(
      `UPDATE crm.territory_assignment SET valid_to = $3
        WHERE tenant_id = $1 AND id = $2 AND valid_from < $3 AND (valid_to IS NULL OR valid_to > $3)
        RETURNING id, territory_id, rep_profile_id, role, valid_from::text, valid_to::text`,
      [tenantId, input.assignmentId, input.endOn],
    );
    const r = rows[0];
    if (r === undefined) {
      throw new OrganisationNotFoundError(
        `no assignment ${input.assignmentId} running across ${input.endOn} — it may not exist, or end before then, or start on or after it`,
      );
    }
    return {
      id: r.id,
      territoryId: r.territory_id,
      repProfileId: r.rep_profile_id,
      role: r.role,
      validFrom: r.valid_from,
      validTo: r.valid_to,
    };
  } catch (err) {
    throw translate(err, `assignment ${input.assignmentId}`, input.endOn);
  }
}

export interface PlacedAccount {
  readonly id: string;
  readonly erpAccountId: string;
  readonly territoryId: string;
  readonly salesLineId: string | null;
  readonly validFrom: string;
  readonly validTo: string | null;
  /** The earlier placement on the same line this one closed, if any. */
  readonly closedPreviousId: string | null;
}

/**
 * Places an account on a territory from a date, closing its current placement on the SAME line.
 *
 * Per line because a doctor is visited by the cardiology force and the respiratory force alike:
 * placing them in a respiratory territory must not take them out of a cardiology one (0132).
 */
export async function placeAccount(
  tx: PoolClient,
  tenantId: string,
  input: { readonly erpAccountId: string; readonly territoryId: string; readonly validFrom: string },
): Promise<PlacedAccount> {
  assertDate("validFrom", input.validFrom);
  const { rows: t } = await tx.query<{ sales_line_id: string | null }>(
    "SELECT sales_line_id FROM crm.territory WHERE tenant_id = $1 AND id = $2",
    [tenantId, input.territoryId],
  );
  if (t[0] === undefined) throw new OrganisationNotFoundError(`no territory ${input.territoryId} in this tenant`);
  const line = t[0].sales_line_id;
  // A placement that starts on or after this date cannot be closed by it (that would leave it
  // empty or inside out), so it is refused by name rather than by the overlap constraint, whose
  // sentence names a function this screen does not offer.
  const { rows: later } = await tx.query<{ code: string; valid_from: string }>(
    `SELECT t.code, a.valid_from::text
       FROM crm.account_assignment a
       JOIN crm.territory t ON t.tenant_id = a.tenant_id AND t.id = a.territory_id
      WHERE a.tenant_id = $1 AND a.erp_account_id = $2 AND a.sales_line_id IS NOT DISTINCT FROM $3
        AND a.valid_from >= $4
      ORDER BY a.valid_from LIMIT 1`,
    [tenantId, input.erpAccountId, line, input.validFrom],
  );
  if (later[0] !== undefined) {
    throw new OrganisationRefusalError(
      "account-placement-overlaps",
      `account-placement-overlaps: account ${input.erpAccountId} is already placed in ${later[0].code} from ${later[0].valid_from}; end that placement first, or place the account from a later date`,
    );
  }
  try {
    const { rows: closed } = await tx.query<{ id: string }>(
      `UPDATE crm.account_assignment SET valid_to = $4
        WHERE tenant_id = $1 AND erp_account_id = $2 AND sales_line_id IS NOT DISTINCT FROM $3
          AND valid_from < $4 AND (valid_to IS NULL OR valid_to > $4)
        RETURNING id`,
      [tenantId, input.erpAccountId, line, input.validFrom],
    );
    const { rows } = await tx.query<{
      id: string;
      erp_account_id: string;
      territory_id: string;
      sales_line_id: string | null;
      valid_from: string;
      valid_to: string | null;
    }>(
      `INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
       VALUES ($1, $2, $3, $4)
       RETURNING id, erp_account_id, territory_id, sales_line_id, valid_from::text, valid_to::text`,
      [tenantId, input.erpAccountId, input.territoryId, input.validFrom],
    );
    const r = rows[0]!;
    return {
      id: r.id,
      erpAccountId: r.erp_account_id,
      territoryId: r.territory_id,
      salesLineId: r.sales_line_id,
      validFrom: r.valid_from,
      validTo: r.valid_to,
      closedPreviousId: closed[0]?.id ?? null,
    };
  } catch (err) {
    throw translate(err, `account ${input.erpAccountId}`, input.validFrom);
  }
}

export async function endAccountPlacement(
  tx: PoolClient,
  tenantId: string,
  input: { readonly id: string; readonly endOn: string },
): Promise<{ readonly id: string; readonly validTo: string }> {
  assertDate("endOn", input.endOn);
  try {
    const { rows } = await tx.query<{ id: string; valid_to: string }>(
      `UPDATE crm.account_assignment SET valid_to = $3
        WHERE tenant_id = $1 AND id = $2 AND valid_from < $3 AND (valid_to IS NULL OR valid_to > $3)
        RETURNING id, valid_to::text`,
      [tenantId, input.id, input.endOn],
    );
    const r = rows[0];
    if (r === undefined) throw new OrganisationNotFoundError(`no account placement ${input.id} running across ${input.endOn}`);
    return { id: r.id, validTo: r.valid_to };
  } catch (err) {
    throw translate(err, `account placement ${input.id}`, input.endOn);
  }
}

/** Reps a screen can pick from, by name or employee number. Active reps only. */
export async function findReps(
  tx: PoolClient,
  tenantId: string,
  q: string | null,
): Promise<readonly { readonly id: string; readonly displayName: string; readonly employeeNumber: string }[]> {
  const term = q === null || q.trim() === "" ? null : `%${q.trim()}%`;
  const { rows } = await tx.query<{ id: string; display_name: string; employee_number: string }>(
    `SELECT id, display_name, employee_number FROM crm.rep_profile
      WHERE tenant_id = $1 AND status = 'active'
        AND ($2::text IS NULL OR display_name ILIKE $2 OR employee_number ILIKE $2)
      ORDER BY display_name LIMIT 50`,
    [tenantId, term],
  );
  return rows.map((r) => ({ id: r.id, displayName: r.display_name, employeeNumber: r.employee_number }));
}

// ---------------------------------------------------------------------------
// Sales lines.
// ---------------------------------------------------------------------------

export interface SalesLine {
  readonly id: string;
  readonly code: string;
  readonly nameEn: string;
  readonly nameAr: string;
  readonly active: boolean;
  /** The roots whose trees belong to this line. */
  readonly rootIds: readonly string[];
  readonly products: readonly {
    readonly id: string;
    readonly erpItemId: string;
    readonly name: string | null;
    readonly validFrom: string;
    readonly validTo: string | null;
  }[];
}

export async function listSalesLines(tx: PoolClient, tenantId: string): Promise<readonly SalesLine[]> {
  const { rows: lines } = await tx.query<{ id: string; code: string; name_en: string; name_ar: string; active: boolean }>(
    "SELECT id, code, name_en, name_ar, active FROM crm.sales_line WHERE tenant_id = $1 ORDER BY code",
    [tenantId],
  );
  const { rows: roots } = await tx.query<{ id: string; sales_line_id: string }>(
    `SELECT t.id, t.sales_line_id FROM crm.territory t
       JOIN crm.territory_parent_on(CURRENT_DATE) p ON p.territory_id = t.id
      WHERE t.tenant_id = $1 AND p.parent_id IS NULL AND t.sales_line_id IS NOT NULL`,
    [tenantId],
  );
  const { rows: products } = await tx.query<{
    id: string;
    sales_line_id: string;
    erp_item_id: string;
    name: string | null;
    valid_from: string;
    valid_to: string | null;
  }>(
    `SELECT lp.id, lp.sales_line_id, lp.erp_item_id, ps.name, lp.valid_from::text, lp.valid_to::text
       FROM crm.sales_line_product lp
       LEFT JOIN crm.product_snapshot ps ON ps.tenant_id = lp.tenant_id AND ps.erp_item_id = lp.erp_item_id
      WHERE lp.tenant_id = $1 AND (lp.valid_to IS NULL OR lp.valid_to > CURRENT_DATE)
      ORDER BY coalesce(ps.name, lp.erp_item_id)`,
    [tenantId],
  );
  return lines.map((l) => ({
    id: l.id,
    code: l.code,
    nameEn: l.name_en,
    nameAr: l.name_ar,
    active: l.active,
    rootIds: roots.filter((r) => r.sales_line_id === l.id).map((r) => r.id),
    products: products
      .filter((p) => p.sales_line_id === l.id)
      .map((p) => ({ id: p.id, erpItemId: p.erp_item_id, name: p.name, validFrom: p.valid_from, validTo: p.valid_to })),
  }));
}

export async function createSalesLine(
  tx: PoolClient,
  tenantId: string,
  input: { readonly code: string; readonly nameEn: string; readonly nameAr: string },
): Promise<{ readonly id: string; readonly code: string }> {
  try {
    const { rows } = await tx.query<{ id: string; code: string }>(
      `INSERT INTO crm.sales_line (tenant_id, code, name_en, name_ar) VALUES ($1, $2, $3, $4) RETURNING id, code`,
      [tenantId, input.code, input.nameEn, input.nameAr],
    );
    return rows[0]!;
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    if (e.code === "23505") {
      throw new OrganisationRefusalError("sales-line-code-taken", `sales-line-code-taken: a sales line with code ${input.code} already exists`);
    }
    throw translate(err, `sales line ${input.code}`, "");
  }
}

/** Puts a whole tree — named by its root — into a line, restamping its nodes and accounts. */
export async function setTreeSalesLine(
  tx: PoolClient,
  input: { readonly rootId: string; readonly salesLineId: string | null },
): Promise<{ readonly territoriesRestamped: number }> {
  try {
    const { rows } = await tx.query<{ n: number }>("SELECT crm.set_tree_sales_line($1, $2) AS n", [
      input.rootId,
      input.salesLineId,
    ]);
    return { territoriesRestamped: rows[0]?.n ?? 0 };
  } catch (err) {
    throw translate(err, `territory ${input.rootId}`, "");
  }
}

export async function addLineProduct(
  tx: PoolClient,
  tenantId: string,
  input: { readonly salesLineId: string; readonly erpItemId: string; readonly validFrom: string; readonly validTo?: string | null },
): Promise<{ readonly id: string }> {
  assertRange(input.validFrom, input.validTo ?? null);
  const { rows: known } = await tx.query(
    "SELECT 1 FROM crm.product_snapshot WHERE tenant_id = $1 AND erp_item_id = $2",
    [tenantId, input.erpItemId],
  );
  if (known.length === 0) {
    throw new OrganisationNotFoundError(`no product ${input.erpItemId} in this tenant's catalogue — sync it from the ERP first`);
  }
  try {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO crm.sales_line_product (tenant_id, sales_line_id, erp_item_id, valid_from, valid_to)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [tenantId, input.salesLineId, input.erpItemId, input.validFrom, input.validTo ?? null],
    );
    return rows[0]!;
  } catch (err) {
    const e = err as { code?: string };
    if (e.code === "23503") throw new OrganisationNotFoundError(`no sales line ${input.salesLineId} in this tenant`);
    throw translate(err, `product ${input.erpItemId} on sales line ${input.salesLineId}`, input.validFrom);
  }
}

export async function endLineProduct(
  tx: PoolClient,
  tenantId: string,
  input: { readonly id: string; readonly endOn: string },
): Promise<{ readonly id: string; readonly validTo: string }> {
  assertDate("endOn", input.endOn);
  const { rows } = await tx.query<{ id: string; valid_to: string }>(
    `UPDATE crm.sales_line_product SET valid_to = $3
      WHERE tenant_id = $1 AND id = $2 AND valid_from < $3 AND (valid_to IS NULL OR valid_to > $3)
      RETURNING id, valid_to::text`,
    [tenantId, input.id, input.endOn],
  );
  const r = rows[0];
  if (r === undefined) throw new OrganisationNotFoundError(`no line product ${input.id} running across ${input.endOn}`);
  return { id: r.id, validTo: r.valid_to };
}

// ---------------------------------------------------------------------------
// The import (docs/ADR-0012).
// ---------------------------------------------------------------------------

export interface ImportReport {
  readonly sha256: string;
  readonly rows: number;
  readonly nodesCreated: number;
  readonly nodesRenamed: number;
  readonly assignmentsCreated: number;
  readonly accountsPlaced: number;
  readonly unchanged: number;
  /**
   * Rows a rehearsal could not try because they take a second person — a manager on a tenant
   * past its first structure. Counted rather than reported as problems: the applied import is
   * proposed whole, and its approval authorises them.
   */
  readonly needingApproval: number;
  readonly problems: readonly ImportProblem[];
  /** True only when the file was written; a dry run, or any problem, writes nothing. */
  readonly applied: boolean;
  readonly dryRun: boolean;
}

/**
 * Applies a file all-or-nothing, or rehearses it.
 *
 * Each row runs in its own savepoint so one bad row is reported by line rather than ending the
 * rehearsal at the first problem; then the whole file is rolled back if it was a dry run or if
 * any row failed. A file with a problem is never half-applied: a structure that is half the
 * spreadsheet is worse than the old one, because nobody can tell which half.
 */
export async function importOrganisation(
  tx: PoolClient,
  tenantId: string,
  csv: string,
  opts: { readonly dryRun: boolean },
): Promise<ImportReport> {
  const parsed = parseOrganisationCsv(csv);
  const problems: ImportProblem[] = [...parsed.problems];
  let nodesCreated = 0;
  let nodesRenamed = 0;
  let assignmentsCreated = 0;
  let accountsPlaced = 0;
  let unchanged = 0;
  let needingApproval = 0;

  const { ordered, cyclic } = orderNodes(parsed.rows);
  for (const line of cyclic) problems.push({ line, message: "this node is part of a parent cycle within the file" });

  await tx.query("SAVEPOINT organisation_import");
  let row = 0;
  const step = async (r: ImportRow, fn: () => Promise<void>): Promise<void> => {
    row += 1;
    const sp = `organisation_import_row_${String(row)}`;
    await tx.query(`SAVEPOINT ${sp}`);
    try {
      await fn();
      await tx.query(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      const translated = translate(err, `line ${String(r.line)}`, "");
      if (opts.dryRun && translated.name === "ConfigFourEyesError" && translated.message.includes("four-eyes-required")) {
        needingApproval += 1;
        return;
      }
      problems.push({ line: r.line, message: translated.message });
    }
  };
  const territoryByCode = async (
    code: string,
  ): Promise<{ id: string; name: string; parent_id: string | null; sales_line_id: string | null } | null> => {
    const { rows } = await tx.query<{ id: string; name: string; parent_id: string | null; sales_line_id: string | null }>(
      `SELECT t.id, t.name, p.parent_id, t.sales_line_id
         FROM crm.territory t JOIN crm.territory_parent_on(CURRENT_DATE) p ON p.territory_id = t.id
        WHERE t.tenant_id = $1 AND t.code = $2`,
      [tenantId, code],
    );
    return rows[0] ?? null;
  };
  const lineByCode = async (code: string): Promise<string> => {
    const { rows } = await tx.query<{ id: string }>("SELECT id FROM crm.sales_line WHERE tenant_id = $1 AND code = $2", [
      tenantId,
      code,
    ]);
    if (rows[0] === undefined) throw new Error(`no sales line with code ${code} — create it first`);
    return rows[0].id;
  };

  for (const r of ordered) {
    if (r.record !== "node" || cyclic.includes(r.line)) continue;
    await step(r, async () => {
      const parent = r.parentCode === null ? null : await territoryByCode(r.parentCode);
      if (r.parentCode !== null && parent === null) throw new Error(`parent ${r.parentCode} does not exist`);
      const lineId = r.lineCode === null ? null : await lineByCode(r.lineCode);
      const existing = await territoryByCode(r.code);
      if (existing === null) {
        if (lineId !== null && parent !== null && parent.sales_line_id !== lineId) {
          throw new Error(`a node takes its parent's sales line; ${r.code} cannot be in ${r.lineCode ?? ""}`);
        }
        await createNode(tx, tenantId, { code: r.code, name: r.name, parentId: parent?.id ?? null, salesLineId: lineId });
        nodesCreated += 1;
        return;
      }
      if ((parent?.id ?? null) !== existing.parent_id) {
        throw new Error(
          `${r.code} exists under a different parent; a parent changes by a dated move on the tree screen, not by an import`,
        );
      }
      if (lineId !== null && existing.sales_line_id !== lineId) {
        throw new Error(`${r.code} is in a different sales line; change a tree's line on the sales lines screen`);
      }
      if (existing.name !== r.name) {
        await renameNode(tx, tenantId, existing.id, { name: r.name });
        nodesRenamed += 1;
      } else {
        unchanged += 1;
      }
    });
  }

  for (const r of parsed.rows) {
    if (r.record === "node") continue;
    await step(r, async () => {
      const territory = await territoryByCode(r.code);
      if (territory === null) throw new Error(`territory ${r.code} does not exist`);
      if (r.record === "rep") {
        const { rows: reps } = await tx.query<{ id: string }>(
          "SELECT id FROM crm.rep_profile WHERE tenant_id = $1 AND employee_number = $2",
          [tenantId, r.employee],
        );
        if (reps[0] === undefined) throw new Error(`no rep with employee number ${r.employee}`);
        const { rows: same } = await tx.query(
          `SELECT 1 FROM crm.territory_assignment
            WHERE tenant_id = $1 AND territory_id = $2 AND rep_profile_id = $3 AND role = $4 AND valid_from = $5
              AND valid_to IS NOT DISTINCT FROM $6::date`,
          [tenantId, territory.id, reps[0].id, r.role, r.validFrom, r.validTo],
        );
        if (same.length > 0) {
          unchanged += 1;
          return;
        }
        await placeRep(tx, tenantId, {
          territoryId: territory.id,
          repProfileId: reps[0].id,
          role: r.role,
          validFrom: r.validFrom,
          validTo: r.validTo,
        });
        assignmentsCreated += 1;
      } else {
        const { rows: same } = await tx.query(
          `SELECT 1 FROM crm.account_assignment
            WHERE tenant_id = $1 AND erp_account_id = $2 AND territory_id = $3
              AND valid_from <= $4 AND (valid_to IS NULL OR valid_to > $4)`,
          [tenantId, r.account, territory.id, r.validFrom],
        );
        if (same.length > 0) {
          unchanged += 1;
          return;
        }
        const placed = await placeAccount(tx, tenantId, {
          erpAccountId: r.account,
          territoryId: territory.id,
          validFrom: r.validFrom,
        });
        if (r.validTo !== null) await endAccountPlacement(tx, tenantId, { id: placed.id, endOn: r.validTo });
        accountsPlaced += 1;
      }
    });
  }

  problems.sort((a, b) => a.line - b.line);
  const applied = !opts.dryRun && problems.length === 0;
  if (applied) await tx.query("RELEASE SAVEPOINT organisation_import");
  else await tx.query("ROLLBACK TO SAVEPOINT organisation_import");
  return {
    sha256: parsed.sha256,
    rows: parsed.rowCount,
    nodesCreated,
    nodesRenamed,
    assignmentsCreated,
    accountsPlaced,
    unchanged,
    needingApproval,
    problems,
    applied,
    dryRun: opts.dryRun,
  };
}
