/**
 * What the CRM can tell someone about, and how loudly.
 *
 * A closed list, mirrored by the CHECK on `crm.notification.kind`, so a typo'd kind is
 * refused by the database rather than delivered to nobody. Each one exists because
 * something in this system produced a signal that previously ended in a log line.
 */
export const NOTIFICATION_KINDS = [
  /** The expiry sweep found expired stock in a rep's bag. */
  "disposal_obligation_raised",
  /** It is still there past the deadline. Goes to the rep AND up the hierarchy. */
  "disposal_obligation_overdue",
  /** A rep submitted a call plan; whoever can approve it is told. */
  "call_plan_submitted",
  "call_plan_approved",
  "call_plan_returned",
  /** Material was sent to a rep who has no other reason to expect it. */
  "sample_transfer_awaiting_acceptance",
  /**
   * The sender took it back before it was accepted.
   *
   * The counterpart to the kind above, and the reason it exists: that one told the
   * receiver material was waiting for them, and after a recall that notification names
   * material sitting in somebody else's bag. Correcting it is not optional — a rep who
   * goes looking for stock the inbox promised them has been sent on an errand by us.
   */
  "sample_transfer_recalled",
  /**
   * A write to the ERP failed permanently.
   *
   * The one signal about something the rep believes already happened: the CRM recorded it,
   * their app said so, and the half they cannot see never landed.
   */
  "erp_write_failed",
  /**
   * An approved claim could not be handed to the ERP, and a human has to unblock it.
   *
   * Raised by the `expense_post` sweep (0031), which is the one scheduled job that acts on
   * money. It fires for the refusals the sweep cannot resolve on its own — the rep has no
   * `erp_employee_id`, or the claim's queued ERP write is already dead-lettered and only a
   * revive will move it — and not for a transport failure, which the outbox retries without
   * anyone's help.
   *
   * This sentence used to name a second case that cannot happen: "the claim's category
   * snapshot names no ledger account". That refusal is `UnmappedCategoryError` at
   * `submitClaim`, so such a claim never reaches `approved` and the sweep never sees it.
   * The sweep only ever caught `RepNotMappedToEmployeeError` until the dead-write block
   * above joined it.
   */
  "expense_post_blocked",
  /**
   * Somebody asked for a configuration change they cannot make alone (0062).
   *
   * The same shape as `call_plan_submitted` above and for the same reason: a request waiting
   * on a second person is a request that needs the second person TOLD. Goes to every other
   * holder of the grant the change answers to — the compliance officers for arming the
   * unattended write-off job, the administrators for re-pointing a ledger account — and
   * never to whoever asked, who already knows.
   *
   * Without it the approval queue is a screen somebody has to think to visit, which is how a
   * four-eyes rule becomes a reason to go back to the psql prompt that this whole lineage
   * exists to get away from.
   */
  "config_change_awaiting_approval",
  /**
   * A change that takes two people has been waiting past its deadline (0064).
   *
   * A SECOND KIND rather than a louder `config_change_awaiting_approval`, and the precedent is
   * `disposal_obligation_overdue` eight entries up: one subject, two facts, and an operator
   * routing kinds to a webhook wants to send the second somewhere the first does not go.
   *
   * Raised ONCE, at `urgent`, when `crm.config_proposal.decide_by` passes — to the people who
   * can decide it and to the administrators, who are the layer that can do something a decider
   * cannot. There is no third notice: escalation here is a state change, not a cadence, because
   * a reminder that arrives every week is one a reader learns to ignore.
   */
  "config_change_approval_overdue",
  /**
   * The nightly integrity check found a CRM row naming an ERP record its own mirror does not
   * hold (0066).
   *
   * ADR-0001 Q1's answer was "no FKs; ACL-enforced integrity plus a nightly orphan check", and
   * `crm.referential_check_run` held the results of a job that did not exist for sixty-one
   * migrations. This is what that job raises, to the administrators, once per reference — the
   * subject is the RUN, so `notification_subject_open` closes the notice when a later check
   * comes back clean.
   *
   * `warning` and not `urgent`. 0005's header names the only two things an orphan can be — an
   * ERP deletion nobody told us about, or an ACL bug — and both want a human this week rather
   * than a page tonight. `urgent` stays what 0064 made it: a deadline that has already passed.
   */
  "referential_orphans_found",
  /**
   * The warehouse issued samples to a rep in the ERP and the CRM saw it (0082, ADR-0005).
   *
   * To the rep, who has to confirm what physically arrived before any of it can be handed
   * out. The subject is the issue, so the notice closes when the issue is received.
   */
  "sample_issue_awaiting_receipt",
  /**
   * A rep reported that what arrived differs from what the ERP issued (0082). To the rep's
   * supervisors, who resolve it; closes when they do.
   */
  "sample_issue_disputed",
  /**
   * The periodic reconciliation found a rep's CRM holdings disagree with what the ERP issued
   * and received back (0084). To the rep's supervisors; closes when a later run is clean.
   */
  "sample_reconciliation_difference",
  /**
   * The ERP changed what it will take from this tenant, as the CRM's agent can observe it (0093):
   * suspended, archived or queued for deletion (writes held), deleted, the agent key no longer
   * accepted — or writes accepted again. To the administrators only, once per change of standing,
   * because what the reader can do about it (reactivate, confirm a deletion, load a key) is an
   * administrator's act and not a rep's. `urgent` for a deletion, `warning` for a hold, `info` for
   * the release.
   */
  "erp_tenant_standing_changed",
  /**
   * The company's CRM plan changed band, or needs to (0120, docs/ADR-0010): it moved up at once
   * because more people can sign in than the band covers, a trial is over its 10-user cap, or the
   * company is past 200 users and needs a quoted plan. To the administrators, once per band reached.
   * Nobody is ever refused a login for billing reasons, so this is information, not a refusal.
   */
  "billing_band_changed",
  /**
   * A manager closed the rep's claim after the ERP refused it (0080, docs/ADR-0004), told to the
   * claimant (0150, docs/ADR-0016). It carries who closed it and why, which is what the rep needs
   * to decide whether to file a corrected claim. Once per claim: a claim is withdrawn once.
   */
  "expense_withdrawn",
  /**
   * The step that gives a company its CRM line has failed repeatedly (0150, docs/ADR-0016): the
   * company keeps full access meanwhile, so nothing else would ever make anybody look. To the
   * administrators, once per error text per escalation threshold.
   */
  "billing_trial_stuck",
  /** 0148 (docs/ADR-0015): a marketing request waits for this person's approval step. */
  "marketing_request_awaiting_decision",
  /** 0148: the requester's marketing request was approved or refused. */
  "marketing_request_decided",
  /**
   * 0180 (docs/ADR-0018): a stock count found a difference that a manager must approve
   * before the adjustment is applied. Goes to whoever the approver chain names at the time,
   * never to the rep who counted.
   */
  "sample_count_awaiting_approval",
  /** 0180 (docs/ADR-0018): to the rep, once, when their count's difference is approved or rejected. */
  "sample_count_adjustment_decided",
  /**
   * 0181 (docs/ADR-0018): a prescriber's licence runs out within the company's warning window.
   * To the compliance officers and to the reps who own the prescriber's account.
   */
  "hcp_licence_expiring",
  /**
   * 0240 (docs/ADR-0024): a year's transfers-of-value disclosure is due within sixty days (30 June
   * of the next year, EFPIA Disclosure Code Section 2.02) and is not finished. To the compliance
   * officers and administrators, once per person per year.
   */
  "disclosure_deadline_approaching",
  /**
   * 0240: the same disclosure is past its deadline and still not finished. A second kind and not a
   * louder first one, for `disposal_obligation_overdue`'s reason: one subject, two facts, and an
   * endpoint may route the second where the first does not go. Once per person per year.
   */
  "disclosure_deadline_passed",
  /**
   * 0260 (docs/ADR-0026): a doctor → pharmacy link the rep queued offline was recorded with the
   * pharmacy already in the register, because the pharmacy it was queued with was refused as a
   * duplicate. To that rep, once per link. Information: nothing waits on it.
   */
  "place_link_redirected",
  /**
   * 0280 (docs/ADR-0028): a submitted expense claim waits for this person's decision — a supervisor
   * of the claimant, or the expense delegate of one who is away. Once per claim and recipient.
   */
  "expense_claim_awaiting_decision",
  /**
   * 0280: every person who could decide a marketing request's pending step is away. To the
   * administrators, once per episode: a second spell of everybody-away on the same step is told again.
   */
  "marketing_deciders_all_away",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const SEVERITIES = ["info", "warning", "urgent"] as const;
export type Severity = (typeof SEVERITIES)[number];

const RANK: Readonly<Record<Severity, number>> = { info: 0, warning: 1, urgent: 2 };

/**
 * Whether a signal clears an endpoint's threshold.
 *
 * In one place because an endpoint that pages a human must not start firing on `info`
 * through a comparison written slightly differently somewhere else.
 */
export function meetsSeverity(severity: Severity, minimum: Severity): boolean {
  return RANK[severity] >= RANK[minimum];
}
