export {
  InvalidTransitionError,
  VISIT_STATUSES,
  VISIT_TRANSITIONS,
  assertTransition,
  canTransition,
  isFinal,
  type VisitStatus,
} from "./status.js";
export {
  OutsideTerritoryError,
  VisitIsFinalError,
  VisitNotFoundError,
  translateVisitError,
} from "./errors.js";
export {
  appendNote,
  getVisit,
  getVisitProducts,
  listVisits,
  recordVisit,
  recordVisitWithProducts,
  setVisitProducts,
  transitionVisit,
  type RecordVisitInput,
  type Visit,
  type VisitProduct,
  type VisitProductInput,
  type VisitQuery,
} from "./store.js";
