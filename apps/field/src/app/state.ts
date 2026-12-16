import type {
  Account,
  Count,
  DisposalPolicy,
  FailedErpWrite,
  Holding,
  IncomingTransfer,
  Me,
  MyNotifyAddress,
  NotifyAddressCoverage,
  Obligation,
  OutboxEntry,
  RecallableTransfer,
  SampleIssue,
  SampleUnit,
  TransferPeer,
  Warehouse,
  ConfigChange,
  ConfigProposal,
  PolicyChange,
} from "@crm/client";

import type { Session } from "../auth.js";
import type { FieldConfig } from "../config.js";

/** One sentence at the top of the screen. See `ui/toast.ts`. */
export interface Flash {
  readonly kind: "good" | "warn" | "error";
  readonly text: string;
}

/**
 * The app: log in, see my accounts, record a visit offline, watch it sync.
 *
 * Hand-rolled rather than framework-rendered, and the reason is the same one that drove
 * the rest of this repo to zero runtime dependencies: every library here would ship to a
 * phone on a rural 3G connection, and this screen is a list and a form. State lives in
 * one object, `render()` rebuilds from it, and the offline behaviour that actually
 * matters lives in `@crm/client` where it is tested without a browser.
 *
 * What the UI owes the rep, and the whole reason it is not just a form:
 *   - it never claims a visit is filed when it is queued;
 *   - it says how stale the account list is, rather than implying it is live;
 *   - a refused visit stays on screen with the server's own sentence attached.
 */
export interface State {
  phase: "booting" | "login" | "ready" | "fatal";
  config: FieldConfig | null;
  session: Session | null;
  me: Me | null;
  accounts: readonly Account[];
  holdings: readonly Holding[];
  /** What the warehouse issued this rep and they have not yet settled (0082). */
  issues: readonly SampleIssue[];
  /** The controlled units this rep answers for (0083). */
  units: readonly SampleUnit[];
  /** The two open halves of a transfer, and who one can be addressed to. */
  incoming: readonly IncomingTransfer[];
  recallable: readonly RecallableTransfer[];
  peers: readonly TransferPeer[];
  /** Counts the server knows about, which is how an OPEN one becomes visible here. */
  counts: readonly Count[];
  /** What this rep must dispose of, soonest deadline first. */
  obligations: readonly Obligation[];
  /** What this rep recorded that the ERP will never hear about unless it is retried. */
  failedErpWrites: readonly FailedErpWrite[];
  /**
   * The depots a return can be addressed to.
   *
   * The one reference list whose absence changes what a rep can DO rather than only what
   * they can see: with no list, a return has no destination to offer and expired stock's
   * only exit is a write-off — material destroyed that a depot could have put back.
   */
  warehouses: readonly Warehouse[];
  /**
   * The SOP parameters the rep is measured against, and who set them.
   *
   * Null until a refresh has answered, which is not the same as "the default": a device
   * that showed thirty days before it had asked would be stating a tenant-wide rule it had
   * never been told.
   */
  policy: DisposalPolicy | null;
  policyChanges: readonly PolicyChange[];
  /** The tenant's configuration history. Only ever non-empty for an `administrator`. */
  configChanges: readonly ConfigChange[];
  /**
   * Changes waiting for a second signature (0062).
   *
   * Only ever non-empty for a holder of the `administrator` or `compliance` grant, and the
   * queue is deliberately short: two columns in the whole schema need two people.
   */
  proposals: readonly ConfigProposal[];
  /**
   * Where THIS rep's notifications are emailed (0065), or that they are not.
   *
   * Null until a refresh has answered, which is not the same as "nowhere": a device saying
   * "nothing is emailed to you" before it had asked would be a claim it has not been told, and
   * the claim a rep would act on by not watching their inbox.
   */
  myNotifyAddress: MyNotifyAddress | null;
  /**
   * Who this tenant could email and who it could not. Administrator only, null until asked.
   *
   * Null rather than a zeroed coverage object for the reason above and one more: `endpoints: 0`
   * is a real and load-bearing answer — it is what says the gaps do not matter yet — so an
   * invented one would read as that answer.
   */
  notifyAddresses: NotifyAddressCoverage | null;
  /**
   * The administrative roles this rep holds, from `GET /v1/me/roles`.
   *
   * Empty is the right default for a device that has not asked: offering a form every write
   * would refuse is worse than making a compliance officer press Refresh once.
   */
  roles: readonly string[];
  /** True while the policy form is open. Only ever reachable with the `compliance` role. */
  editingPolicy: boolean;
  cachedAt: number | null;
  outbox: readonly OutboxEntry[];
  online: boolean;
  /** The account a visit is being recorded against, if the form is open. */
  recording: Account | null;
  /** The lot being disbursed, if that form is open. */
  disbursing: Holding | null;
  /** The lot being transferred to a colleague, if that form is open. */
  transferring: Holding | null;
  /** True while the count form is open. A count is the whole bag, not one lot. */
  counting: boolean;
  /** The lot being taken out of custody, and why this screen was opened. */
  writingOff: { holding: Holding; because: "expired" | "chosen" } | null;
  /** The lot going back to a warehouse, if that form is open. */
  returning: Holding | null;
  message: Flash | null;
  blocked: string | null;
  syncing: boolean;
}

export const state: State = {
  phase: "booting",
  config: null,
  session: null,
  me: null,
  accounts: [],
  holdings: [],
  issues: [],
  units: [],
  incoming: [],
  recallable: [],
  peers: [],
  counts: [],
  obligations: [],
  failedErpWrites: [],
  warehouses: [],
  policy: null,
  policyChanges: [],
  configChanges: [],
  proposals: [],
  myNotifyAddress: null,
  notifyAddresses: null,
  roles: [],
  editingPolicy: false,
  cachedAt: null,
  outbox: [],
  // `?? true` so a module that imports this outside a browser (a test) does not read
  // `undefined` into a boolean.
  online: globalThis.navigator?.onLine ?? true,
  recording: null,
  disbursing: null,
  transferring: null,
  counting: false,
  writingOff: null,
  returning: null,
  message: null,
  blocked: null,
  syncing: false,
};

/**
 * THE SHARED STATE IS FOR WHAT EXISTS TODAY. A new area keeps its own state in its own folder
 * (`screens/<area>/state.ts`) rather than adding fields here: this file is the one every area
 * imports, so it is the one two parallel changes would both edit. Only data the SHELL or the
 * reference refresh needs — who is signed in, the queue, the network — belongs here.
 */
