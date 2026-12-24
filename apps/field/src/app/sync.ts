import {
  AccountList,
  ConfigChangeList,
  ConfigProposalList,
  CountList,
  DisposalPolicy,
  FailedErpWriteList,
  HoldingList,
  IncomingTransferList,
  Me,
  MyNotifyAddress,
  MyRoles,
  NotifyAddressCoverage,
  ObligationList,
  PolicyChangeList,
  RecallableTransferList,
  SampleIssueList,
  SampleUnitList,
  TransferPeerList,
  WarehouseList,
  syncOnce,
  type CachedReference,
  type SyncReport,
} from "@crm/client";

import type { Session } from "../auth.js";
import { clearSession, writeSession } from "../session-store.js";
import { claimPlaceCaches } from "./device-caches.js";
import { render } from "../shell/render.js";
import { t } from "./i18n.js";
import { noteBillingHold } from "./billing-hold.js";
import { authorId } from "./names.js";
import { runtime } from "./runtime.js";
import { state } from "./state.js";

/**
 * The two loops every screen depends on: sending the queue, and re-reading the reference data.
 *
 * `drain` sends what the device holds through `@crm/client`'s engine; `refreshReference` reads
 * who is signed in and every list the original screens show, and writes the device cache.
 *
 * A NEW AREA DOES NOT EXTEND `refreshReference`. That function is the cache's contract with the
 * shell, and every area adding a read to it would serialise every screen's data behind every
 * other's. A new screen fetches what it needs in its route's `load` and keeps it in its own
 * state (see the contributor guide).
 */
/** What a forced token refresh answered; the words of `screens/auth/crm-session.ts`. */
export type SessionRefreshAnswer = "refreshed" | "still_valid" | "no_refresh_token" | "ended" | "offline";

/**
 * The session refresher, registered by the session keeper at boot rather than imported, so
 * this module does not depend on the sign-in screens that depend on it.
 */
let sessionRefresher: ((force: boolean) => Promise<SessionRefreshAnswer>) | null = null;

export function setSessionRefresher(refresh: ((force: boolean) => Promise<SessionRefreshAnswer>) | null): void {
  sessionRefresher = refresh;
}

/**
 * What the drain does when the server said the token is no good (docs/ADR-0016, closing
 * ADR-0007's open item). A CRM session carries a refresh token, so an access token the server
 * refused — expired a minute early by a skewed clock, or rotated on another tab — is renewed
 * first and the queue sent again, once. Signing the rep out is for when that cannot work:
 *
 * - `retry`: the refresh produced a new access token; send the queue again with it.
 * - `wait`: there is no network to refresh over; keep the session and the queue, and say so.
 * - `ended`: the refresh itself was refused; the keeper has already ended the session.
 * - `sign_in`: no refresh is possible (an external provider's session, or no keeper wired).
 */
export function afterReauthenticate(answer: SessionRefreshAnswer | null, alreadyRetried: boolean): "retry" | "wait" | "ended" | "sign_in" {
  if (answer === null || alreadyRetried) return "sign_in";
  if (answer === "refreshed") return "retry";
  if (answer === "offline") return "wait";
  if (answer === "ended") return "ended";
  // `still_valid` after a refusal means the server rejects a token this device thinks is
  // good — refreshing again would loop — and `no_refresh_token` means there is nothing to use.
  return "sign_in";
}

export async function drain(opts: { manual: boolean; revive?: boolean; afterRefresh?: boolean }): Promise<void> {
  const { store, transport } = runtime;
  if (store === null || transport === null || state.blocked !== null || state.syncing) return;
  if (!state.online && !opts.manual) return;

  let author = authorId();
  if (author === null && state.online && state.session !== null && state.phase === "ready") {
    // A session signed in with no network has never reached `/v1/me`, so this device does
    // not know whose rows it is holding. The moment it CAN ask, it must — otherwise the
    // queue stays unsendable until somebody notices the Refresh button, which is how a
    // rep's day sits on a device for a week. Asked here rather than in the `online`
    // handler so that every path into a drain gets it: the browser's event, the Sync
    // button, and coming back to a backgrounded tab.
    await refreshReference();
    author = authorId();
  }
  if (author === null) {
    // Nothing can be sent without knowing whose rows these are, and nothing should be: a
    // row sent under the wrong rep is a record naming somebody who did not do it.
    if (opts.manual) {
      state.message = { kind: "warn", text: t("unknownAuthorNoSend") };
      render();
    }
    return;
  }

  // Which CUSTODY movements are in flight, named before they can leave the queue. Any of
  // them settling changes a balance the screen is showing from its own arithmetic.
  const CUSTODY_KINDS = new Set([
    // A confirmation puts stock in the bag and a report takes an issue off the to-do list;
    // either settling makes the issues list and the holdings stale.
    "issue_confirmation",
    "issue_discrepancy",
    "disbursement",
    "transfer",
    "acceptance",
    "recall",
    // A commit is the one that moves a balance for a count; the lines and the document
    // itself write nothing. A CANCEL is here too, because the optimistic figures a count
    // wrote on this screen are a claim that abandoning it withdraws.
    "count_commit",
    "count_cancel",
    // A write-off changes a balance AND may be what clears a disposal obligation, so the
    // refresh re-reads both lists.
    "write_off",
    // A return does both of those AND is the only one whose landing leaves something for
    // the ERP to accept, which the same refresh reads.
    "return_to_warehouse",
  ]);
  const custodyIdsBefore = state.outbox.filter((e) => CUSTODY_KINDS.has(e.kind)).map((e) => e.id);

  state.syncing = true;
  render();
  let report: SyncReport;
  try {
    report = await syncOnce({
      store,
      transport,
      now: () => Date.now(),
      // A person asking, or the browser saying the network is back, is information the
      // backoff does not have. Without this, Sync now does nothing for up to half an
      // hour after one failure — which the live run caught doing exactly that.
      revive: opts.revive === true || opts.manual,
      repProfileId: author,
    });
  } finally {
    state.syncing = false;
  }
  state.outbox = await store.readOutbox();

  if (report.stopped !== null) {
    state.blocked = report.stopped.reason;
  } else if (report.held !== null) {
    // 0120: the company's subscription refused the writes. Nothing was rejected and nothing
    // counted an attempt; the rows wait on this device and the billing area revives them the
    // moment the subscription is active again (`app/billing-hold.ts`).
    state.message = { kind: "warn", text: t("billingHeld") };
    noteBillingHold(report.held.reason, Date.now());
  } else if (report.reauthenticate) {
    // The token is gone or expired. A renewable session is renewed and the queue sent once
    // more; otherwise the queue is untouched and the rep signs in again. Nothing is lost and
    // nothing is retried against the refused token.
    const answer =
      sessionRefresher !== null && state.session?.refreshToken !== undefined && opts.afterRefresh !== true
        ? await sessionRefresher(true)
        : null;
    const next = afterReauthenticate(answer, opts.afterRefresh === true);
    if (next === "retry") {
      render();
      return drain({ ...opts, afterRefresh: true });
    }
    if (next === "wait") {
      state.message = { kind: "warn", text: t("sessionRefreshWaiting") };
      render();
      return;
    }
    if (next === "ended") {
      render();
      return;
    }
    clearSession();
    state.session = null;
    state.phase = "login";
    state.message = { kind: "warn", text: t("sessionExpiredNothingLost") };
  } else if (report.accepted.length > 0 || report.rejected.length > 0) {
    const bits: string[] = [];
    if (report.accepted.length > 0) bits.push(t("reportSent", { count: report.accepted.length }));
    if (report.rejected.length > 0) bits.push(t("reportRefused", { count: report.rejected.length }));
    if (report.retrying.length > 0) bits.push(t("reportRetrying", { count: report.retrying.length }));
    state.message = { kind: report.rejected.length > 0 ? "warn" : "good", text: bits.join(t("reportJoin")) };
  }

  // A drain that settled a custody movement makes the local balances stale — an accepted
  // one confirms the optimistic arithmetic, and a REFUSED one means the stock never moved
  // and the screen is now wrong in the other direction. The server is the authority on
  // both, so one read puts it right rather than leaving a number nobody can trust. It also
  // re-reads the two transfer lists, which is how an acceptance or a recall disappears
  // from the screen that offered it.
  //
  // The ids are collected BEFORE the drain, because an accepted row is gone from the
  // queue afterwards and its kind with it. The first version of this asked the queue
  // after the fact and so refreshed after every accepted visit too.
  const settled = new Set([...report.accepted, ...report.rejected.map((r) => r.id)]);
  if (
    custodyIdsBefore.some((id) => settled.has(id)) &&
    state.online &&
    state.blocked === null &&
    state.phase === "ready"
  ) {
    await refreshReference();
  }

  if (report.accepted.length === 0 && report.rejected.length === 0 && opts.manual && report.held === null) {
    state.message = report.retrying.length > 0
      ? { kind: "warn", text: t("couldNotReach", { count: report.retrying.length }) }
      : { kind: "good", text: t("nothingToSend") };
  }
  render();
}

export async function refreshReference(): Promise<void> {
  const { store, transport } = runtime;
  if (transport === null || store === null) return;
  const meResult = await transport.get("/v1/me");
  if (meResult.kind === "status" && meResult.status === 401) {
    clearSession();
    state.session = null;
    state.phase = "login";
    state.message = { kind: "warn", text: t("sessionExpired") };
    render();
    return;
  }
  if (meResult.kind !== "ok") {
    state.message = {
      kind: meResult.kind === "network" ? "warn" : "error",
      text: meResult.kind === "network" ? t("noNetworkShowingCache") : t("serverSaid", { detail: meResult.detail ?? String(meResult.status) }),
    };
    if (meResult.kind === "status" && meResult.problemKind === "tenant_deleted") {
      state.blocked = meResult.detail ?? t("tenantDeleted");
    }
    render();
    return;
  }

  const me = Me.safeParse(meResult.body);
  const accountsResult = await transport.get("/v1/accounts");
  const holdingsResult = await transport.get("/v1/samples/holdings");

  // A REQUEST THAT FAILED IS NOT A CONTRACT MISMATCH, and conflating them was a real
  // defect: these are three requests, so a rep who loses signal between the first and the
  // second was told "the server's reply did not match the contract this app was built
  // against" — which sends somebody hunting a version mismatch that does not exist, when
  // the truth is that the network went away mid-refresh. Found by a gate assertion that
  // kept being overwritten by this message at random.
  const unreachable = [accountsResult, holdingsResult].find((r) => r.kind !== "ok");
  if (unreachable !== undefined) {
    state.message =
      unreachable.kind === "network"
        ? { kind: "warn", text: t("networkWentAway") }
        : { kind: "error", text: t("serverSaid", { detail: unreachable.detail ?? String(unreachable.status) }) };
    render();
    return;
  }

  const accounts = accountsResult.kind === "ok" ? AccountList.safeParse(accountsResult.body) : null;
  const holdings = holdingsResult.kind === "ok" ? HoldingList.safeParse(holdingsResult.body) : null;
  if (!me.success || accounts === null || !accounts.success || holdings === null || !holdings.success) {
    // Now this message means what it says: the server answered, and what it answered is
    // not the shape this build was written against.
    state.message = { kind: "error", text: t("contractMismatch") };
    render();
    return;
  }

  // The transfer lists are fetched after the three above and treated as OPTIONAL: a server
  // older than these routes answers 404, and a device that refused to show a rep their
  // accounts and stock because of that would be broken by a feature it does not need.
  // Unreadable means "keep what the cache had" rather than "the list is empty", because an
  // empty list is a claim — "nothing is waiting for you" — and this code has no grounds
  // for it.
  // What the warehouse issued this rep and they have not settled (0082), and the controlled
  // units they answer for (0083). Both optional in the sense the transfer lists are: a
  // server older than these routes answers 404, and "keep what the cache had" is the only
  // honest reading of no answer.
  const issuesResult = await transport.get("/v1/samples/issues?open=true");
  const issues = issuesResult.kind === "ok" ? SampleIssueList.safeParse(issuesResult.body) : null;
  const unitsResult = await transport.get("/v1/samples/units?status=held");
  const units = unitsResult.kind === "ok" ? SampleUnitList.safeParse(unitsResult.body) : null;
  const incomingResult = await transport.get("/v1/samples/transfers/incoming");
  const incoming = incomingResult.kind === "ok" ? IncomingTransferList.safeParse(incomingResult.body) : null;
  const recallableResult = await transport.get("/v1/samples/transfers/recallable");
  const recallable = recallableResult.kind === "ok" ? RecallableTransferList.safeParse(recallableResult.body) : null;
  const peersResult = await transport.get("/v1/samples/transfer-peers");
  const peers = peersResult.kind === "ok" ? TransferPeerList.safeParse(peersResult.body) : null;
  // The counts matter for one reason: an OPEN one refuses every count afterwards
  // (`uq_sample_count_one_open`), so a rep whose last count was left open needs to see it
  // rather than meet it as a conflict.
  const countsResult = await transport.get("/v1/samples/counts");
  const counts = countsResult.kind === "ok" ? CountList.safeParse(countsResult.body) : null;
  const obligationsResult = await transport.get("/v1/samples/obligations");
  const obligations = obligationsResult.kind === "ok" ? ObligationList.safeParse(obligationsResult.body) : null;
  // What the ERP never heard about. Read on every refresh rather than only after a return,
  // because a mirror can die days later — the relay retries on its own schedule and gives
  // up on its own schedule, neither of which this device knows about.
  const failedResult = await transport.get("/v1/erp-writes/failed");
  const failed = failedResult.kind === "ok" ? FailedErpWriteList.safeParse(failedResult.body) : null;
  // The depots. Fetched every refresh and kept on failure like the rest — an empty list is
  // the claim "there is nowhere to send stock back to", and losing the list would quietly
  // turn every return on this device back into a write-off.
  const warehousesResult = await transport.get("/v1/samples/warehouses");
  const warehouses = warehousesResult.kind === "ok" ? WarehouseList.safeParse(warehousesResult.body) : null;
  // The rule every rep is measured against, its history, and whether this rep is one of the
  // two people in the tenant who may change it. `GET /v1/me/roles` has existed since 0023
  // with "so a client can decide which admin screens to show" in its own comment and no
  // consumer; this is the consumer.
  const policyResult = await transport.get("/v1/samples/disposal-policy");
  const policy = policyResult.kind === "ok" ? DisposalPolicy.safeParse(policyResult.body) : null;
  const policyChangesResult = await transport.get("/v1/samples/disposal-policy/history?limit=5");
  const policyChanges =
    policyChangesResult.kind === "ok" ? PolicyChangeList.safeParse(policyChangesResult.body) : null;
  const rolesResult = await transport.get("/v1/me/roles");
  const roles = rolesResult.kind === "ok" ? MyRoles.safeParse(rolesResult.body) : null;
  /**
   * The tenant's configuration history (0061) — fetched only for an administrator.
   *
   * CONDITIONAL, unlike every read above it, and on the roles this same refresh just
   * learned rather than on the ones in state: `GET /v1/admin/config-changes` is
   * administrator-only, so asking unconditionally would mean every rep's device taking a
   * 403 on every refresh. A read that is expected to fail is a read that trains whoever
   * watches the logs to ignore them.
   *
   * It is also the only reference read here that is NOT cached, deliberately. The policy
   * above is cached because a deadline is the point and does not move while a rep is
   * offline; this is an audit trail an administrator reads at a desk, with a network, and
   * writing a tenant's configuration history to a SHARED device's IndexedDB would leave it
   * there for whoever signs in next — the hazard the role reset below exists to close.
   */
  const mayAdminister = roles !== null && roles.success && roles.data.roles.includes("administrator");
  const configResult = mayAdminister ? await transport.get("/v1/admin/config-changes?limit=5") : null;
  const configChanges =
    configResult !== null && configResult.kind === "ok"
      ? ConfigChangeList.safeParse(configResult.body)
      : null;
  /**
   * What is waiting for a second signature (0062) — for a holder of EITHER grant.
   *
   * Conditional on the roles this refresh just learned, like the read above it and for the
   * same reason: the route answers 403 to a rep with neither grant, and a read expected to
   * fail trains whoever watches the logs to ignore them.
   *
   * Either grant, because the queue spans both: an SOP change answers to `compliance` and a
   * ledger re-pointing to `administrator`, and an administrator who cannot see that an SOP
   * change is stuck has no way to know a second compliance officer needs appointing — which
   * is the one administrative act that unblocks it.
   */
  const mayDecide =
    roles !== null &&
    roles.success &&
    (roles.data.roles.includes("administrator") || roles.data.roles.includes("compliance"));
  const proposalsResult = mayDecide ? await transport.get("/v1/admin/four-eyes?pending=true") : null;
  const proposals =
    proposalsResult !== null && proposalsResult.kind === "ok"
      ? ConfigProposalList.safeParse(proposalsResult.body)
      : null;
  /**
   * Where this rep's own signals go (0065) — UNCONDITIONAL, unlike the two reads above.
   *
   * Every rep may ask, and every rep needs to: 0064's escalation exists to reach somebody who
   * has not opened the app in a week, and a rep who is told "we emailed you" and did not get
   * it has nowhere else to look. The honest answer is often "nowhere", which is the answer
   * worth having — it is what they take to an administrator.
   *
   * NOT CACHED, like the configuration history and for a related reason: it is a mailbox,
   * which is personal data about whoever is signed in, and a shared device's IndexedDB would
   * keep it for whoever signs in next.
   */
  const myAddressResult = await transport.get("/v1/me/notify-address");
  const myAddress =
    myAddressResult.kind === "ok" ? MyNotifyAddress.safeParse(myAddressResult.body) : null;
  /**
   * The to-do list: who could be emailed, who could not, and whether it matters yet.
   *
   * Administrator only and conditional on the roles this refresh just learned, like the
   * configuration history — and not cached, for the same two reasons, of which the second is
   * sharper here: this list is every rep's mailbox, not one.
   */
  const addressesResult = mayAdminister ? await transport.get("/v1/admin/notify-addresses") : null;
  const addresses =
    addressesResult !== null && addressesResult.kind === "ok"
      ? NotifyAddressCoverage.safeParse(addressesResult.body)
      : null;

  state.me = me.data;
  // The places caches are this rep's from now on; somebody else's are cleared (docs/ADR-0026).
  claimPlaceCaches(me.data.repProfileId);
  // Stamp the session with the rep it turned out to be, so a later cold start can tell
  // whether the cache on this device belongs to whoever is signed in now.
  if (state.session !== null && state.session.repProfileId !== me.data.repProfileId) {
    state.session = { ...state.session, repProfileId: me.data.repProfileId };
    writeSession(state.session);
  }
  state.accounts = accounts.data.data;
  state.holdings = holdings.data.data;
  if (issues !== null && issues.success) state.issues = issues.data.data;
  if (units !== null && units.success) state.units = units.data.data;
  if (incoming !== null && incoming.success) state.incoming = incoming.data.data;
  if (recallable !== null && recallable.success) state.recallable = recallable.data.data;
  if (peers !== null && peers.success) state.peers = peers.data.data;
  if (counts !== null && counts.success) state.counts = counts.data.data;
  if (obligations !== null && obligations.success) state.obligations = obligations.data.data;
  if (failed !== null && failed.success) state.failedErpWrites = failed.data.data;
  if (warehouses !== null && warehouses.success) state.warehouses = warehouses.data.data;
  if (policy !== null && policy.success) state.policy = policy.data;
  if (policyChanges !== null && policyChanges.success) state.policyChanges = policyChanges.data.data;
  // Assigned from the ANSWER, and emptied when there was no answer to have: a rep who lost
  // the administrator grant this morning must not keep last night's history on screen.
  state.configChanges = configChanges !== null && configChanges.success ? configChanges.data.data : [];
  // Emptied when there was no answer to have, for the roles' own reason: a rep who lost the
  // grant this morning must not keep an approve button that the server now refuses.
  state.proposals = proposals !== null && proposals.success ? proposals.data.data : [];
  // NULLED rather than emptied when there was no answer, which is the difference between a
  // list and a report: an empty `proposals` is a true statement ("nothing is waiting"), where
  // a zeroed coverage report would state that this tenant has nobody to address.
  state.myNotifyAddress = myAddress !== null && myAddress.success ? myAddress.data : null;
  state.notifyAddresses = addresses !== null && addresses.success ? addresses.data : null;
  // Assigned even when the list is EMPTY, unlike the reads above: an empty set of roles is a
  // real answer and the one that must stick, or a rep who lost their grant this morning
  // would keep a form the server now refuses.
  if (roles !== null && roles.success) state.roles = roles.data.roles;
  state.cachedAt = Date.now();
  const cache: CachedReference = {
    me: me.data,
    accounts: accounts.data.data,
    visits: [],
    holdings: holdings.data.data,
    issues: state.issues,
    units: state.units,
    incoming: state.incoming,
    recallable: state.recallable,
    peers: state.peers,
    counts: state.counts,
    obligations: state.obligations,
    failedErpWrites: state.failedErpWrites,
    warehouses: state.warehouses,
    ...(state.policy !== null ? { policy: state.policy } : {}),
    policyChanges: state.policyChanges,
    roles: state.roles,
    fetchedAt: state.cachedAt,
  };
  await store.writeCache(cache);
  render();
}

export function adoptSession(session: Session): void {
  // A new session is a new person until the server says otherwise. Whatever reference
  // data is on screen belongs to whoever was signed in before, so it goes now rather
  // than lingering until `/v1/me` answers — which, offline, is never.
  if (state.me !== null && state.me.repProfileId !== session.repProfileId) {
    state.me = null;
    state.accounts = [];
    state.holdings = [];
    state.issues = [];
    state.units = [];
    state.incoming = [];
    state.recallable = [];
    state.peers = [];
    state.counts = [];
    state.obligations = [];
    state.failedErpWrites = [];
    state.warehouses = [];
    // The policy is the tenant's and would be the same for the next rep — the ROLES are not,
    // and a form left on screen for somebody who does not hold the grant is the whole shape
    // of mistake the shared-device work exists to stop. Both go, because a policy with no
    // provenance on screen beside somebody else's name is no better.
    state.policy = null;
    state.policyChanges = [];
    state.configChanges = [];
    state.proposals = [];
    state.roles = [];
    state.editingPolicy = false;
    state.cachedAt = null;
  }
  writeSession(session);
  // Known now when the sign-in said who this is; otherwise `/v1/me` claims them (docs/ADR-0026).
  claimPlaceCaches(session.repProfileId);
  state.session = session;
  state.phase = "ready";
  state.message = null;
  render();
  void refreshReference().then(() => drain({ manual: false }));
}
