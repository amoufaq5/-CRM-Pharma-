export {
  APPROVAL_BACKOFF,
  ORDERING_BACKOFF,
  PERIOD_BACKOFF,
  TRANSIENT_BACKOFF,
  nextDelayMs,
  policyFor,
  type BackoffPolicy,
} from "./backoff.js";
export {
  SETTLED_BY,
  STOCK_INSUFFICIENT,
  STOCK_REFUSALS,
  classify,
  isTerminal,
  type ClassifyInput,
  type Outcome,
  type OutcomeKind,
  type SettledBy,
} from "./outcome.js";
export {
  UnknownOperationError,
  dispatch,
  idempotencyKeyFor,
  parseOperation,
  type ParsedOperation,
} from "./dispatch.js";
export {
  claimBatch,
  enqueueOutbox,
  markDead,
  markDelivered,
  markHeld,
  markRetry,
  outboxLag,
  reclaimStale,
  type EnqueueInput,
  type OutboxLag,
  type OutboxRow,
  // Part of `enqueueOutbox`'s public return type, so a consumer that has to branch on it
  // can name it. Without this export the only way to say "the state the enqueue reported"
  // was `Awaited<ReturnType<typeof enqueueOutbox>>["state"]`, which is how `packages/sample`
  // had to spell it.
  type OutboxState,
} from "./store.js";
export {
  EXECUTION_REFUSAL_HINTS,
  agentApprovalOperation,
  findRowProposal,
  proposalMarker,
  proposalRequestFor,
  type AgentProposalDesk,
} from "./approval.js";
export { shortfallOf, type StockShortfall } from "./stock-shortfall.js";
export {
  ERP_LIFECYCLES,
  ERP_STATE_MARKER,
  movedMarker,
  movedStateOf,
  transitionReach,
  type EntityLifecycle,
  type TransitionReach,
  type TransitionShape,
} from "./transition-reach.js";
export { OutboxRelay, type RelayEvent, type RelayOptions, type RelayResult } from "./relay.js";
export {
  HOLDING_STANDINGS,
  checkErpConnection,
  recordStanding,
  standingHoldsWrites,
  summariseErpConnection,
  type ErpConnectionOptions,
  type ErpConnectionProbe,
  type ErpConnectionResult,
} from "./connection.js";
export {
  DeadLetterNotFoundError,
  deadLetter,
  deadLetters,
  outboxLetterOwner,
  raiseDeadLetterAlarm,
  reviveDeadLetter,
  teamDeadLetters,
  type DeadLetter,
  type DeadLetterAlarm,
  type OutboxLetterOwner,
} from "./dead-letters.js";
export {
  attemptHistory,
  recentDeaths,
  summariseAttemptHistory,
  type AttemptHistorySummary,
  type DeadLetterAttempt,
} from "./attempt-history.js";
export {
  PROBE_TIMEOUT_MS,
  probeTargetRecord,
  type ProbeOptions,
  type ProbeReader,
  type ProbeTarget,
  type ProbeVerdict,
} from "./probe.js";
