import { AGENT_REFUSAL, ErpError, type AgentProposal, type AgentProposalRequest } from "@crm/acl";

import type { ParsedOperation } from "./dispatch.js";
import { TargetAlreadyPresentError } from "./outcome.js";
import { probeTargetRecord, type ProbeReader } from "./probe.js";
import type { OutboxRow } from "./store.js";
import { movedMarker, transitionReach } from "./transition-reach.js";

/**
 * When the ERP says a PERSON must do it (docs/ADR-0002, CrossEngin ADR-0502).
 *
 * The CRM reaches a shipped ERP as an agent. The ERP lets an agent read on its own, write a
 * `create`/`update` only where an administrator granted that exact `Entity.action`, and NEVER
 * fire a `transition` or a `delete` alone — those answer `403 agent_approval_required` with the
 * operation id and `propose: "POST /v1/agent/proposals"`. The ERP's design is that the agent then
 * files the exact request, a person approves it in the ERP's inbox, and the ERP runs it AS THAT
 * PERSON, so the record and its audit row name somebody who decided.
 *
 * WHY THE RELAY FILES IT, rather than dead-lettering the row and telling the rep. A rep cannot
 * fix an ERP autonomy rule: the refusal is not about their write being wrong, it is the ERP's
 * maker-checker control doing its job, and the person who has to act sits in the ERP. Dead-
 * lettering would put the request in front of the one person who cannot approve it, and lose it
 * for the one who can. Filing puts it in that person's inbox and keeps the outbox row alive and
 * WAITING — not delivered, because nothing has landed until somebody says yes.
 *
 * HOW A ROW FINDS ITS PROPOSAL AGAIN. The ERP stores the rationale verbatim, so each proposal the
 * relay files carries a marker naming the outbox row and its episode (`revive_count`), and the
 * next attempt looks for it among the agent's own proposals. Keyed on the episode so a REVIVE of
 * a rejected request files a new one instead of re-reading the old "no". A waiting proposal for
 * the identical request filed under an earlier marker is matched too: the ERP dedupes filing on
 * the request's digest and answers with the old one, so it is the same request either way.
 *
 * THE ANSWER, per proposal status:
 *   pending                         — wait (retry_approval), re-checking on a long backoff
 *   approved                        — delivered, `settled_by = 'person_approved'` (0077)
 *   failed                          — dead: a person said yes and the ERP refused the write itself
 *   rejected / withdrawn / expired  — dead: nobody will run it; the rep may revive it to ask again
 *
 * For a `create`, the target is read back FIRST, as `dispatch` already does for an ambiguous
 * failure: a record the ERP holds under the CRM-minted id is the write having landed (a person
 * approved it, or somebody created it), whatever the proposal list says. That read also covers
 * the one gap the list has — it answers only the 50 most recently decided proposals.
 */

/** The marker the relay writes into a rationale, and searches for. Not a secret, and stable. */
export function proposalMarker(row: Pick<OutboxRow, "id" | "revive_count">): string {
  return `[crm-outbox ${row.id} r${String(row.revive_count)}]`;
}

/** What one outbox row's write would be, as a proposal the ERP can replay. */
export function proposalRequestFor(
  row: OutboxRow,
  op: ParsedOperation,
  operationId: string,
): AgentProposalRequest {
  const action = op.kind === "transition" ? `the '${op.name}' transition on` : `${op.kind} of`;
  const rationale =
    `The CRM (pharma field force) asks a person to approve the ${action} ${row.entity} ${row.target_record_id}, ` +
    `which the ERP will not let the CRM's agent do alone. It comes from CRM ${row.source_table} ${row.source_id}. ` +
    proposalMarker(row);
  return {
    operationId,
    // `id` is the ERP's path parameter on every record route (operate-runtime `ID_PARAM`); a create
    // has none, and carries the CRM-minted id in its body instead, exactly as `dispatch` sends it.
    params: op.kind === "create" ? {} : { id: row.target_record_id },
    body: op.kind === "create" ? { ...row.payload, id: row.target_record_id } : { ...row.payload },
    rationale,
  };
}

/** Whether a stored proposal is for this row's target. */
function sameTarget(p: AgentProposal, row: OutboxRow, op: ParsedOperation): boolean {
  if (op.kind === "create") return p.body !== null && p.body["id"] === row.target_record_id;
  return p.params["id"] === row.target_record_id;
}

function newestFirst(a: AgentProposal, b: AgentProposal): number {
  return a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;
}

/** Picks the proposal that answers for this row, or null when none does. Pure. */
export function findRowProposal(
  listed: { readonly pending: readonly AgentProposal[]; readonly decided: readonly AgentProposal[] },
  row: OutboxRow,
  op: ParsedOperation,
  operationId: string,
): AgentProposal | null {
  const marker = proposalMarker(row);
  const all = [...listed.pending, ...listed.decided].filter((p) => p.operationId === operationId);
  const marked = all.filter((p) => p.rationale.includes(marker) && sameTarget(p, row, op)).sort(newestFirst);
  if (marked.length > 0) {
    // A waiting one outranks a decided one: a revive files a new proposal under the same marker
    // only if the old one is no longer pending, so two marked rows mean the newer is current.
    return marked.find((p) => p.status === "pending") ?? marked[0]!;
  }
  // The ERP's digest dedupe: an identical request filed under an earlier episode's marker.
  // Only a WAITING one — a decided one from an earlier episode is that episode's answer.
  return (
    listed.pending
      .filter((p) => p.operationId === operationId && sameTarget(p, row, op))
      .sort(newestFirst)[0] ?? null
  );
}

// ---------------------------------------------------------------------------
// What `dispatch` raises, and `classify` reads. Package-private, like the probe's two.
// ---------------------------------------------------------------------------

/** A person in the ERP has not decided yet. The row waits. */
export class AwaitingApprovalError extends Error {
  constructor(
    readonly proposalId: string,
    readonly operationId: string,
    readonly filedNow: boolean,
  ) {
    super(
      `waiting for a person in the ERP to approve agent proposal ${proposalId} (${operationId})` +
        (filedNow ? " — filed by this attempt" : ""),
    );
    this.name = "AwaitingApprovalError";
  }
}

/**
 * What an ERP refusal of an APPROVED proposal means, for the codes whose remedy is not in the
 * code itself. Appended to the dead reason, which is what the rep, their manager and the
 * dead-letter view read.
 *
 * `maker_cannot_approve` is the ERP's segregation of duties (`--segregation-of-duties`,
 * CrossEngin ADR-0421/0433): an approve-class transition (`approve`, `post`, `mark_paid`,
 * `reimburse`) run by the person who created the record. The person approved in good faith and
 * nothing about the write is wrong — a DIFFERENT person has to approve the next proposal, which
 * reviving this row files (docs/ADR-0003).
 */
export const EXECUTION_REFUSAL_HINTS: Readonly<Record<string, string>> = {
  maker_cannot_approve:
    "the ERP's segregation of duties: the person who created this ERP record cannot also " +
    "approve it. Retry this write and have a second person approve the new request in the ERP",
  maker_checker_unverifiable:
    "the ERP's segregation of duties could not tell who created this record or who approved, " +
    "so it refused; check the record's creator in the ERP, then retry this write",
  invalid_transition:
    "the ERP record was not in a state this step accepts — something else moved it; check the " +
    "record in the ERP before retrying this write",
};

/** A person approved it and the ERP ran it as them. The write landed. */
export class ApprovedByPersonError extends Error {
  constructor(
    readonly proposalId: string,
    readonly recordId: string | null,
  ) {
    super(`a person in the ERP approved agent proposal ${proposalId}, and the ERP ran it as them`);
    this.name = "ApprovedByPersonError";
  }
}

/** Nobody will run it: rejected, withdrawn, expired, or approved and then refused by the ERP. */
export class ApprovalRefusedError extends Error {
  constructor(
    readonly proposalId: string,
    readonly status: string,
    readonly detail: string,
  ) {
    super(`agent proposal ${proposalId} was ${status} in the ERP: ${detail}`);
    this.name = "ApprovalRefusedError";
  }
}

/**
 * The proposal was not run, but the record is already where it would have left it — somebody moved
 * it there in the ERP by hand (docs/ADR-0016). The write's effect is at the ERP; it settles as a
 * read-back, because the relay saw the record, not a decision.
 */
export class TransitionReachedError extends Error {
  constructor(
    readonly proposalId: string,
    readonly recordId: string,
    readonly state: string,
  ) {
    super(
      `the ERP record ${recordId} is already "${state}", where this transition takes it — somebody moved it in ` +
        `the ERP outside the CRM; agent proposal ${proposalId} was not needed`,
    );
    this.name = "TransitionReachedError";
  }
}

/** The ERP refused to take the proposal at all. `retryable` says whether waiting can help. */
export class ProposalFilingRefusedError extends Error {
  constructor(
    readonly code: string,
    readonly detail: string,
    readonly retryable: boolean,
  ) {
    super(`the ERP would not take the agent proposal (${code}): ${detail}`);
    this.name = "ProposalFilingRefusedError";
  }
}

/** The proposal could not be looked up or filed this time (a network fault, a 5xx). */
export class ApprovalUnresolvedError extends Error {
  constructor(readonly underlying: unknown) {
    super(
      `could not reach the agent proposal routes: ${underlying instanceof Error ? underlying.message : String(underlying)}`,
    );
    this.name = "ApprovalUnresolvedError";
  }
}

/** The ERP capabilities this module needs. `ErpClient` satisfies it. */
export interface AgentProposalDesk extends ProbeReader {
  agentProposals(tenantId: string): Promise<{
    readonly pending: readonly AgentProposal[];
    readonly decided: readonly AgentProposal[];
  }>;
  fileAgentProposal(
    tenantId: string,
    request: AgentProposalRequest,
  ): Promise<{ readonly proposal: AgentProposal; readonly existing: boolean }>;
}

/** Whether an error is the ERP's "a person must do this", with the operation it named. */
export function agentApprovalOperation(error: unknown): string | null {
  if (!(error instanceof ErpError) || error.code !== AGENT_REFUSAL.approvalRequired) return null;
  const raw = error.raw;
  if (typeof raw !== "object" || raw === null) return null;
  const operationId = (raw as Record<string, unknown>)["operationId"];
  return typeof operationId === "string" && operationId.length > 0 ? operationId : null;
}

/** Filing refusals the relay cannot wait out, and the sentence each one owes a human. */
const FILING_REFUSALS: Readonly<Record<string, { readonly retryable: boolean; readonly hint: string }>> = {
  [AGENT_REFUSAL.proposalNotPermitted]: {
    retryable: false,
    hint: "the CRM agent's ERP roles do not permit this act, so it may not even ask; an ERP administrator must give the agent a role that does (docs/ADR-0002)",
  },
  [AGENT_REFUSAL.personOnly]: {
    retryable: false,
    hint: "no ERP agent may ask for this; a person must do it in the ERP",
  },
  [AGENT_REFUSAL.proposalParamsMismatch]: { retryable: false, hint: "the CRM built the request wrong — a CRM bug" },
  [AGENT_REFUSAL.proposalOperationUnknown]: {
    retryable: false,
    hint: "this ERP does not serve the operation for this tenant",
  },
  // Granted between the refusal and the filing: the next attempt's write simply succeeds.
  [AGENT_REFUSAL.proposalNotNeeded]: { retryable: true, hint: "the agent may now do this alone; retrying the write" },
  [AGENT_REFUSAL.proposalQueueFull]: {
    retryable: true,
    hint: "50 of the CRM agent's requests are already waiting for a person in the ERP",
  },
};

/**
 * Decides what an `agent_approval_required` means for this row. Returns the error `dispatch`
 * should raise; never throws.
 */
export async function resolveAgentApproval(
  desk: AgentProposalDesk,
  row: OutboxRow,
  op: ParsedOperation,
  operationId: string,
): Promise<Error> {
  if (op.kind === "create") {
    const probe = await probeTargetRecord(desk, {
      tenantId: row.tenant_id,
      entity: row.entity,
      recordId: row.target_record_id,
    });
    // Read back, so it settles as a read-back (0076's `read_back`), not as an approval: the
    // relay saw the record, not the decision.
    if (probe.kind === "present") return new TargetAlreadyPresentError(row.target_record_id, null);
  }

  let proposal: AgentProposal | null;
  let filedNow = false;
  try {
    const listed = await desk.agentProposals(row.tenant_id);
    proposal = findRowProposal(listed, row, op, operationId);
    if (proposal === null) {
      const filed = await desk.fileAgentProposal(row.tenant_id, proposalRequestFor(row, op, operationId));
      proposal = filed.proposal;
      filedNow = !filed.existing;
    }
  } catch (err) {
    if (err instanceof ErpError) {
      const known = FILING_REFUSALS[err.code];
      if (known !== undefined) {
        return new ProposalFilingRefusedError(err.code, `${known.hint}${err.detail !== undefined ? ` (${err.detail})` : ""}`, known.retryable);
      }
    }
    return new ApprovalUnresolvedError(err);
  }

  switch (proposal.status) {
    case "pending":
      return new AwaitingApprovalError(proposal.id, operationId, filedNow);
    case "approved":
      return new ApprovedByPersonError(proposal.id, proposal.resultRecordId);
    case "failed": {
      const code = proposal.resultError;
      const moved = await movedOutsideCrm(desk, row, op);
      if (moved?.kind === "reached") return new TransitionReachedError(proposal.id, row.target_record_id, moved.state);
      const hint = code !== null ? EXECUTION_REFUSAL_HINTS[code] : undefined;
      return new ApprovalRefusedError(
        proposal.id,
        "approved by a person and then refused",
        `${String(proposal.resultStatus ?? "?")} ${code ?? "no reason recorded"}` +
          (moved?.kind === "moved" ? ` — ${movedSentence(moved.state)}` : hint !== undefined ? ` — ${hint}` : ""),
      );
    }
    default: {
      const moved = await movedOutsideCrm(desk, row, op);
      if (moved?.kind === "reached") return new TransitionReachedError(proposal.id, row.target_record_id, moved.state);
      return new ApprovalRefusedError(
        proposal.id,
        proposal.status,
        (proposal.decisionNote ?? (proposal.status === "expired" ? "nobody decided it before it expired" : "no note given")) +
          (moved?.kind === "moved" ? ` — ${movedSentence(moved.state)}` : ""),
      );
    }
  }
}

/**
 * The record's own state against the transition this row asked for, read back once on a terminal
 * answer (docs/ADR-0016). Null when the row is not a transition, the record could not be read, or
 * the relay knows no lifecycle for it — the answer is then reported exactly as before.
 */
async function movedOutsideCrm(
  desk: ProbeReader,
  row: OutboxRow,
  op: ParsedOperation,
): Promise<{ readonly kind: "reached" | "moved"; readonly state: string } | null> {
  if (op.kind !== "transition") return null;
  const probe = await probeTargetRecord(desk, { tenantId: row.tenant_id, entity: row.entity, recordId: row.target_record_id });
  if (probe.kind !== "present") return null;
  const reach = transitionReach(row.entity, op.name, probe.record);
  return reach.kind === "reached" || reach.kind === "moved" ? reach : null;
}

function movedSentence(state: string): string {
  return (
    `the ERP record is now "${state}": somebody moved it in the ERP outside the CRM, so this step can ` +
    `never run against it. Retrying will not help; withdraw the claim, or put the record right in the ERP ` +
    movedMarker(state)
  );
}
